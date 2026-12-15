import { createServer } from "node:net";
import { once } from "node:events";
import { liveImage, signedBrowser } from "./test/browser-runner.ts";
import { png } from "../sandbox-runner/test/viewport.ts";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type * as FsPromises from "node:fs/promises";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { relaySigner, relayVerifier } from "../consumers/rocketchat-token.ts";
import { postgresLedger } from "../ledger.ts";
import { defaultQuestionLimits, postgresQuestionLog } from "../limits.ts";
import { acquireOwnership, defaultOwnership } from "../ownership.ts";
import { seal } from "../secrets/types.ts";
import { signatureHeader, signedHeaders, timestampHeader } from "../signing.ts";
import { scriptedModel, type Scripted, type Step } from "../test/fake-model.ts";
import { ownDatabase } from "../test/own-database.ts";
import { type FakeBot, fakeRocketChat, testRoles, tokenTestTeam } from "../test/token-agent.ts";
import { versions } from "../status.ts";
import { callCost, postgresSpend, postgresTokenUsage } from "../token-agent/accounting.ts";
import { slots } from "../token-agent/admission.ts";
import { hostHealth, tokenHost } from "../token-agent/host.ts";
import { relayIngress } from "../token-agent/ingress.ts";
import { parseRegistry, type Registry } from "../token-agent/model.ts";
import type { Update } from "../token-agent/relay-update.ts";
import type { TokenConnectors } from "../token-agent/connectors.ts";
import { agentSpec, specRefusal } from "../token-agent/spec.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { postgresPresenceStore } from "../token-agent/state.ts";
import { tokenMemoryThread } from "../token-agent/presence.ts";
import { postgresTaintStore } from "../token-agent/data-guard.ts";
import { workspaceFilesTool } from "../tools/catalogue.ts";
import { teamTools } from "../tools/index.ts";
import { countedModel } from "../usage-model.ts";
import { type ExecRequest, type ExecResult, type RenderRequest, RunnerError, type Settled } from "../sandbox-runner/protocol.ts";
import type { RpcClient } from "../sandbox-runner/rpc-client.ts";
import type { BrowserRunner, CommandParts } from "./call.ts";
import { until } from "../test/until.ts";
import { matchStanding } from "./standing.ts";
import { subjectOf } from "./subject.ts";
import { commandSubject } from "./command-subject.ts";
import type * as Locks from "./locks.ts";
import { holdRoom, isQuarantined } from "./locks.ts";
import { classifyWorkspacePath, roomDir, roomKey, roomRootDir, threadDir, threadKey } from "./paths.ts";
import { RunCustody } from "./run-quarantine.ts";
import { mayHaveRunLine, notStartedLine, pausedLine, runnerLine, stopUnconfirmedLine } from "./sandbox-client.ts";
import { postgresWorkspaceActionStore, type WorkspaceActionStore } from "./store.ts";
import { untrustedNote } from "./visible.ts";
import { workspaceSweeper } from "./sweep.ts";

// Two boundaries the engine owns, watched from the test side with no seam in production: where a call starts waiting
// for a room's lock (locks.ts lockOpenRoom and inOpenRoom), and a path walk (realpath), which a test can hold at one
// named path. Both pass straight through to the real functions.
const gates = vi.hoisted(() => ({ entered: [] as string[], walk: undefined as { suffix: string; reached: number; open: Promise<void> } | undefined }));
vi.mock("./locks.ts", async (importOriginal) => {
  const real = await importOriginal<typeof Locks>();
  return {
    ...real,
    lockOpenRoom: (roomRoot: string) => { gates.entered.push(roomRoot); return real.lockOpenRoom(roomRoot); },
    inOpenRoom: <T>(roomRoot: string, work: () => Promise<T>, refused: () => Promise<T>) => { gates.entered.push(roomRoot); return real.inOpenRoom(roomRoot, work, refused); },
    folderInUse: <T>(roomRoot: string, dir: string, work: () => Promise<T>) => { gates.entered.push(roomRoot); return real.folderInUse(roomRoot, dir, work); },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const realpath = (async (path: string, ...rest: unknown[]) => {
    const walk = gates.walk;
    if (walk !== undefined && path.endsWith(walk.suffix)) { gates.walk = undefined; walk.reached += 1; await walk.open; }
    return (real.realpath as (...args: unknown[]) => Promise<string>)(path, ...rest);
  }) as typeof real.realpath;
  return { ...real, realpath };
});

// A token agent's thread files, room folders and approval cards (ADR 0070) at
// their real boundaries: Mastra's contained LocalFilesystem on a temp root, the
// workspace_actions table, the access ledger and Mastra's memory and snapshots
// in Postgres, and the signed /relay door for clicks. All ids, names and text
// are synthetic.

const url = ownDatabase("workspace_files");
const secret = "synthetic-synthetic-synthetic-synthetic";
const relayAppId = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
const team = tokenTestTeam();
const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
const prices = { "test/scripted": { input: "1000", cachedInput: "1000", output: "2000" } };
const bot = { id: "bot-files-1", username: "files-bot", token: "synthetic-files-token-0123456789" };
const asker = { id: "user-asker-1", username: "asker-one" }, other = { id: "user-other-2", username: "other-two" };
const agentId = "files-agent";
const entry = (agent: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  agent: { agentId, userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed", "chan-other"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test", flushMs: 250, maxEditsPerTurn: 20 }, ...agent },
  // Room for one person's next question while the last one's turn is still letting go of its slot.
  // Files ticked (catalogue.ts workspaceFilesTool), unless a test's own profile says otherwise.
  tokenFile: "/run/secrets/files-bot", turnReserveNanoUsd: 20_000_000, limits: { running: 10, perHour: 1000, perDay: 1000 }, profile: { tools: [workspaceFilesTool] }, ...extra,
});
// Built from parts so no secret scanner mistakes the synthetic fixture for a real token.
const token = ["gh", "p_", "Synthetic0Value1Only2For3Tests4"].join(""), email = "synthetic.reader@example.com";

/** A workspace_actions row as Postgres returns it. */
interface Row { action_id: string; reply_id: string; run_id: string; tool_call_id: string; args_sha256: string; tool_name: string; target_path: string; decision: string; outcome: string | null; approver_user_id: string | null; bytes: string | null; content_sha256: string | null; standing_approval_id: string | null }

// Every log line and relay update wakes the waits, which check their condition again then. A wait has no timer of
// its own: Vitest's testTimeout (vitest.config.ts) is the only clock, so a slow runner gets the same time everywhere.
// Each pending wait keeps what it waits for, and a test that ends with one still pending names it.
const listeners = new Map<() => void, string>();
const changed = (): void => { for (const listener of [...listeners.keys()]) listener(); };
function waitFor(check: () => boolean, what: string): Promise<void> {
  return new Promise((resolve) => {
    const listen = (): void => { if (!check()) return; listeners.delete(listen); resolve(); };
    listeners.set(listen, what);
    listen();
  });
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  const pending = [...listeners.values()];
  // Cleared first, so a wait a timed-out test left behind is not woken by the stopping hosts' log lines, nor by the next test.
  listeners.clear();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  if (pending.length > 0) throw new Error(`still waiting for ${pending.join(", ")}`);
});

/** One schema, one workspace root and one fake workspace; `boot` starts a token host on them, again after a stop. */
async function world(agent: Record<string, unknown> = {}, options: { offline?: boolean; extra?: Record<string, unknown>; bots?: readonly FakeBot[]; connectors?: TokenConnectors; settings?: Partial<{ maxBytes: number; maxInodes: number; maxReadBytes: number }>; uploads?: boolean; commands?: CommandParts; browser?: BrowserRunner; host?: Record<string, unknown>; withdrawRetryMs?: number; wrapActions?: (real: WorkspaceActionStore) => WorkspaceActionStore } = {}) {
  const registry = parseRegistry({ agents: [entry(agent, options.extra)], ...(options.host === undefined ? {} : { host: options.host }) });
  const connectors = options.connectors;
  const schema = `files_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const pool = new pg.Pool({ connectionString: url, max: 8 });
  // pool.end() settles before its clients' sockets close (test/own-database.ts ownPool): waiting for them keeps the
  // file's forced drop from ending a closing client with 57P01, an error no test caused.
  const sockets: Promise<unknown>[] = [];
  pool.on("connect", (client) => { sockets.push(new Promise((resolve) => { client.once("end", resolve); })); });
  cleanups.push(async () => { await pool.end(); await Promise.all(sockets); });
  await pool.query(`create schema ${schema}`);
  const root = mkdtempSync(join(tmpdir(), "workspace-root-"));
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); return Promise.resolve(); });
  const rawActions = postgresWorkspaceActionStore(pool, schema);
  await rawActions.init();
  const actions = options.wrapActions === undefined ? rawActions : options.wrapActions(rawActions);
  const owner = await acquireOwnership({ database: { connectionString: url ?? "" }, team: "token-test", schema, settings: defaultOwnership, log: () => undefined });
  cleanups.push(() => owner.release());
  const bots = [bot, ...(options.bots ?? [])];
  const rc = fakeRocketChat(bots);
  for (const person of [asker, other]) rc.user(person.id, person.username);
  for (const room of ["chan-listed", "chan-other"]) rc.room(room, "c", [...bots.map((one) => one.id), asker.id, other.id]);
  const updates: Update[] = [];
  const logs: Record<string, unknown>[] = [];
  const verify = relayVerifier(seal(secret));
  // A stand-in for the relay app's POST /update: it takes only a body signed with the relay secret and keeps it, but
  // does not check the message's owner, the order of seq or a final update as the app does.
  // With `uploads`, files the agent posted into a thread (rooms.media, then rooms.mediaConfirm), as Rocket.Chat answers
  // each, by name; without it the fake server has no upload and every post fails.
  const uploads: string[] = [];
  const uploadTypes: string[] = [];
  const events: string[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const reqUrl = input instanceof Request ? input.url : String(input);
    if (reqUrl.endsWith("/api/v1/logout")) { events.push("logout"); changed(); return Response.json({ status: "success" }); }
    const media = options.uploads !== true ? undefined : /\/api\/v1\/rooms\.(media|mediaConfirm)\//.exec(reqUrl)?.[1];
    if (media === "media") {
      const form = input instanceof Request ? await input.formData() : init?.body instanceof FormData ? init.body : undefined;
      const file = form?.get("file");
      uploads.push(file instanceof File ? file.name : "");
      uploadTypes.push(file instanceof File ? file.type : "");
      return Response.json({ success: true, file: { _id: `upload-${String(uploads.length)}` } });
    }
    if (media === "mediaConfirm") return Response.json({ success: true, message: { _id: `posted-${String(uploads.length)}` } });
    if (typeof input !== "string" || input !== "http://relay.invalid/update") return rc.fetch(input, init);
    const body = typeof init?.body === "string" ? init.body : "", headers = new Headers(init?.headers);
    if (!verify(headers.get(signatureHeader) ?? undefined, headers.get(timestampHeader) ?? undefined, body)) return new Response(null, { status: 401 });
    const parsed = JSON.parse(body) as Update;
    updates.push(parsed);
    if (parsed.final === true) events.push(`final:${parsed.messageId}`);
    changed();
    return new Response(null, { status: 200 });
  };
  const settings = { root, expiryHours: 24, maxBytes: 1024 * 1024, maxInodes: 10_000, retentionDays: 30, maxReadBytes: 10 * 1024 * 1024, previewBytes: 1500, cardMaxBytes: 3072, ...options.settings };
  // The access ledger's writes fail while this is set, as a database that is down does.
  const ledger = { down: false };
  /** Starts a host; `hold` can keep the model's nth call waiting until a promise settles. */
  const boot = async (steps: Scripted[], hold?: (call: number) => Promise<void> | undefined, overrideRegistry?: Registry) => {
    const activeRegistry = overrideRegistry ?? registry;
    const storage = new PostgresStore({ id: "workspace-test", pool, schemaName: schema });
    await storage.init();
    const store = postgresPresenceStore(pool, schema);
    await store.init();
    const taint = postgresTaintStore(pool, schema);
    await taint.init();
    const scripted = scriptedModel(steps);
    let calls = 0;
    const model = { ...scripted.model, doStream: async (options: Parameters<typeof scripted.model.doStream>[0]) => { calls += 1; await hold?.(calls); return scripted.model.doStream(options); } };
    // A turn's deadline is as long as Vitest's testTimeout: no test here waits for one to run out.
    const host = tokenHost({
      team: options.offline ? { ...team, offlineHeld: [] } : team, spec: (entry) => agentSpec(entry, { team, config, connectors, filesEnabled: true }), refusal: (entry) => specRefusal(entry, { team, config, connectors, filesEnabled: true, internet: options.commands?.settings.internet }), storage, store, taint, lost: owner.lost, connectors,
      engine: slots(activeRegistry.host.maxInFlight), host: activeRegistry.host, limits: defaultQuestionLimits, rcUrl: "http://rc.invalid", fetch: fetchImpl, socket: rc.socket,
      relayAppId, relayUpdate: { url: "http://relay.invalid/update", sign: relaySigner(seal(secret)) }, personKey: (id) => `person-${id}`, maxSteps: 6, deadlineMs: 60_000, retryDelaysMs: [],
      partition: async (id) => {
        const real = await postgresLedger(storage.db, schema, 365, id);
        return { ledger: { ...real, write: (rows) => ledger.down ? Promise.reject(new Error("synthetic ledger failure")) : real.write(rows) }, usage: await postgresTokenUsage(pool, schema, 31, id), questions: await postgresQuestionLog(storage.db, schema, id) };
      },
      spend: await postgresSpend(pool, schema, undefined), cost: (call) => callCost(prices, call),
      model: (usage) => ({ model: countedModel(model as unknown as Parameters<typeof countedModel>[0], usage, "answer", "test/scripted") }),
      tools: (set, access) => teamTools(set.tools, config, fetch, access), log: (line) => { logs.push(line); changed(); }, turns: new Map(), files: { settings, actions, commands: options.commands, browser: options.browser },
      ...(options.withdrawRetryMs === undefined ? {} : { approvals: { expiryHours: 24, cardMaxBytes: 3072, actions, withdrawRetryMs: options.withdrawRetryMs } }),
      roles: testRoles(rc).roles, about: { versions: versions(), changelog: "", config },
    }, activeRegistry, (one) => seal(bots.find((item) => item.id === one.agent.userId)?.token ?? bot.token));
    await host.build();
    // As main.ts does it: after the build and before any click or listener, approved cards left unfinished are closed.
    await host.recoverInterrupted();
    await host.start();
    const door = relayIngress({ verify, presences: host.presences, entries: host.entries, vote: host.vote, approve: host.approve, log: (line) => { logs.push(line); changed(); } });
    const click = async (person: typeof asker, decision: "approve" | "approve-thread" | "approve-room" | "deny", card: { actionId: string; replyId: string }, roomId = "chan-listed") => {
      const body = JSON.stringify({ kind: "approval", nonce: randomUUID(), agentId, actionId: card.actionId, decision, roomId, replyId: card.replyId, userId: person.id, username: person.username });
      return (await door(new Request("http://host.invalid/relay", { method: "POST", headers: signedHeaders(secret, body), body }))).json() as Promise<unknown>;
    };
    const stop = async () => { host.stop("signal"); await host.finished(); };
    cleanups.push(stop);
    return { host, click, stop, prompts: scripted.prompts, tools: scripted.tools, health: () => hostHealth(host.presences, testRoles(rc).roles, [], host.toolHealth, host.filesReach, false, host.browserState) };
  };
  const ask = (text: string, tmid?: string, file?: { name: string; type: string; bytes: Buffer }, room = "chan-listed", person = asker) => {
    const message = rc.post(person.id, room, `@files-bot ${text}`, { mention: true, ...(tmid === undefined ? {} : { tmid }), ...(file === undefined ? {} : { file }) });
    const threadId = tmid ?? message._id;
    return { threadId, messageId: message._id, fileId: message.files?.[0]?._id ?? "", dir: threadDir(root, agentId, room, threadId) };
  };
  const rows = async (): Promise<Row[]> => (await pool.query<Row>(`select * from ${schema}.workspace_actions order by created_at`)).rows;
  const answered = () => logs.filter((line) => line["event"] === "token-agent-answer-posted").length;
  const cardOf = (update: Update) => update.blocks.some((block) => block["blockId"] === "token-agent-approval-card");
  /** How many answers have shown a card, and the newest pending card's ids and buttons. */
  const cards = () => new Set(updates.filter(cardOf).map((update) => update.messageId)).size;
  const pendingCard = async () => {
    const row = (await rows()).filter((one) => one.decision === "pending").at(-1);
    const shown = updates.filter((update) => update.messageId === row?.reply_id && cardOf(update)).at(-1);
    const buttons = (shown?.blocks ?? []).filter((block) => String(block["blockId"]).startsWith("token-agent-approval-card"))
      .flatMap((block) => block["type"] === "actions" ? block["elements"] : []) as { text: { text: string } }[];
    return { actionId: String(row?.action_id), replyId: String(row?.reply_id), buttons: buttons.map((button) => button.text.text) };
  };
  /** Everything the engine stored or logged, as text: its rows, Mastra's memory and snapshots, the ledger and the log. */
  const kept = async (): Promise<string> => JSON.stringify([await rows(), ...await Promise.all(["mastra_messages", "mastra_workflow_snapshot", "agent_core_access_ledger"].map(async (table) => (await pool.query<Record<string, unknown>>(`select * from ${schema}.${table}`)).rows)), logs]);
  const sweep = () => workspaceSweeper({ settings, actions, log: (line) => { logs.push(line); } }).stop();
  /** Waits until `count` answers have shown a card, then gives the newest pending one. */
  const cardAt = async (count: number, what: string) => { await waitFor(() => cards() >= count, what); return pendingCard(); };
  /** A paused answer is posted with its card; the decided one is posted again, on that card's message, by the approval. */
  const settled = (replyId: string) => waitFor(() => logs.some((line) => line["event"] === "token-agent-answer-posted" && line["via"] === "approval" && line["replyId"] === replyId), "the resumed answer");
  const refusals = () => logs.filter((line) => line["event"] === "workspace-approval-refused" && line["reason"] === "replay-refused").length;
  return { rc, schema, pool, root, actions, updates, uploads, uploadTypes, events, logs, ledger, boot, ask, rows, answered, cardOf, cards, pendingCard, cardAt, settled, refusals, kept, sweep };
}
type World = Awaited<ReturnType<typeof world>>;

const write = "mastra_workspace_write_file", read = "mastra_workspace_read_file", pull = "workspace_pull_attachment";
const roomSave = (name: string, content = `Synthetic ${name}.`): Step => ({ toolCalls: [{ name: write, input: { path: `../_room/${name}`, content } }] });
/** Each file tool result a model request carried, in order: the tool and the `approval` field its result had. */
/** A command's result reaches the model as JSON text (sandbox-client.ts commandOutput); every other one as JSON. */
const jsonOf = (value: unknown): unknown => { if (typeof value !== "string") return value; try { return JSON.parse(value) as unknown; } catch { return undefined; } };
const approvals = (prompt: unknown): [string, unknown][] => (prompt as { role: string; content: unknown }[])
  .flatMap((message) => message.role === "tool" && Array.isArray(message.content) ? message.content as { type: string; toolName: string; output?: { value?: unknown } }[] : [])
  .filter((part) => part.type === "tool-result" && part.toolName.startsWith("mastra_workspace_"))
  .map((part) => [part.toolName, (jsonOf(part.output?.value) as Record<string, unknown> | undefined)?.["approval"]]);

/** Asks for a delete of a file the thread already holds, and waits for its card; the run is then paused. */
async function pausedDelete(w: World, steps: Step[] = [{ toolCalls: [{ name: "mastra_workspace_delete", input: { path: "report.md" } }] }], prepare?: (dir: string) => void) {
  const first = await w.boot(steps);
  const asked = w.ask("remove the report");
  mkdirSync(asked.dir, { recursive: true });
  writeFileSync(join(asked.dir, "report.md"), "Synthetic report.");
  prepare?.(asked.dir);
  await waitFor(() => w.updates.some(w.cardOf), "the approval card");
  const row = (await w.rows()).find((one) => one.decision === "pending");
  const card = { actionId: String(row?.action_id), replyId: String(row?.reply_id) };
  return { first, asked, row, card };
}

describe.skipIf(url === undefined)("an agent's thread files and approval cards", () => {
  it("reads the DM files listed before an approval click and excludes later uploads", async () => {
    const name = "rocketchat_attachment_read", room = "dm-files";
    const w = await world({}, { extra: { profile: { tools: [workspaceFilesTool, name] } } });
    w.rc.room(room, "d", [bot.id, asker.id]);
    const toolCalls: NonNullable<Step["toolCalls"]> = [];
    const agent = await w.boot([roomSave("draft.md"), { toolCalls }, { text: "Read." }]);
    const at = Date.now();
    const post = (text: string, index: number) => {
      const file = { name: `note${index}.txt`, type: "text/plain", bytes: Buffer.from(`synthetic contents ${index}`) };
      const message = w.rc.post(asker.id, room, text, { file, at: at + index, live: index === 0 });
      toolCalls.push({ name, input: { messageId: message._id, fileId: message.files?.[0]?._id } });
    };
    post("save a draft and read my notes", 0);
    post("", 1);
    const card = await w.cardAt(1, "the DM approval");
    post("", 2);
    expect(await agent.click(asker, "approve", card, room)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    const prompt = JSON.stringify(agent.prompts.at(-1));
    expect(prompt).toContain("synthetic contents 0");
    expect(prompt).toContain("synthetic contents 1");
    expect(prompt).not.toContain("synthetic contents 2");
  });

  it("works in its thread's files, pauses a delete on a card, runs it once after an engine restart, and keeps no root, secret or address", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w, [
      { toolCalls: [{ name: write, input: { path: "draft.md", content: "Synthetic draft." } }] },
      { toolCalls: [{ name: read, input: { path: "notes.txt" } }] },
      { toolCalls: [{ name: read, input: { path: "notes.txt", encoding: "base64" } }] },
      { toolCalls: [{ name: read, input: { path: "locked.txt" } }] },
      // A read in the same step as the delete: its result is in the snapshot of the run paused on the delete.
      { toolCalls: [{ name: read, input: { path: "notes.txt" } }, { name: "mastra_workspace_delete", input: { path: "report.md" } }] },
    ], (dir) => {
      writeFileSync(join(dir, "notes.txt"), `Synthetic notes.\ntoken ${token}\nowner ${email}\n`);
      writeFileSync(join(dir, "locked.txt"), "Synthetic locked.");
      chmodSync(join(dir, "locked.txt"), 0o000);
    });
    const shown = w.updates.find(w.cardOf);
    expect(shown?.final).toBeUndefined();
    expect(shown?.msg).toBe("Delete `report.md` from this thread's files? Only the person who asked can decide. Expires in 24 hours.");
    // Paused, the run lives in Mastra's snapshot, which is read for leaks below as well.
    expect((await w.pool.query(`select 1 from ${w.schema}.mastra_workflow_snapshot`)).rowCount).toBeGreaterThan(0);
    const paused = await w.kept();
    // The engine restarts: a new host and Mastra agent on the same Postgres store, table and workspace root.
    await first.stop();
    const second = await w.boot([{ text: "The report is deleted." }]);
    expect(await second.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await waitFor(() => w.updates.at(-1)?.final === true, "the resumed answer");
    expect(w.updates.slice(w.updates.indexOf(shown!) + 1).some(w.cardOf)).toBe(false);
    expect([existsSync(join(asked.dir, "report.md")), existsSync(join(asked.dir, "draft.md"))]).toEqual([false, true]);
    const rows = await w.rows();
    expect(rows.map((row) => [row.tool_name, row.target_path, row.decision, row.outcome])).toEqual([
      [write, "draft.md", "not-needed", "ok"], [read, "notes.txt", "not-needed", "ok"], [read, "notes.txt", "not-needed", "error"],
      [read, "locked.txt", "not-needed", "error"], [read, "notes.txt", "not-needed", "ok"], ["mastra_workspace_delete", "report.md", "approved", "ok"],
    ]);
    const written = rows[0];
    expect([Number(written?.bytes), written?.content_sha256]).toEqual([16, createHash("sha256").update("Synthetic draft.").digest("hex")]);
    // The card is spent: a second click, and a replay of the approved call itself, are both refused.
    const approved = rows[5];
    expect(await second.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-decided" });
    expect(await w.actions.consumeApproved(agentId, String(approved?.run_id), String(approved?.tool_call_id), String(approved?.args_sha256))).toEqual({ status: "refused" });
    expect((await w.rows())[5]?.outcome).toBe("ok");
    // The model read the notes with the token and address redacted; nothing sent, stored or logged keeps them or the root.
    const sent = JSON.stringify(first.prompts);
    expect(sent).toContain("Synthetic notes.");
    expect(sent).toContain("[redacted_secret]");
    const kept = await w.kept();
    for (const seen of [sent, JSON.stringify(second.prompts), paused, kept]) for (const one of [w.root, realpathSync(w.root), token, email]) expect(seen).not.toContain(one);
  });

  it("refuses a click from someone who is not the approver, and any click once a replay refused the card, and leaves the card and the file as they were", async () => {
    const w = await world();
    const { first, asked, row, card } = await pausedDelete(w);
    expect(await first.click(other, "approve", card)).toEqual({ outcome: "refused", reason: "not-approver" });
    expect((await w.rows())[0]?.decision).toBe("pending");
    // A replay of the still-pending call marks its card refused for good: the asker's own click no longer reopens it.
    expect(await w.actions.consumeApproved(agentId, String(row?.run_id), String(row?.tool_call_id), String(row?.args_sha256))).toEqual({ status: "refused" });
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-decided" });
    expect(await w.actions.decide({ ...card, agentId, roomId: "chan-listed" }, "approved", asker.id, 24)).toEqual({ status: "already-decided", decision: "pending" });
    const [kept] = await w.rows();
    expect([kept?.decision, kept?.outcome, existsSync(join(asked.dir, "report.md"))]).toEqual(["pending", "replay-refused", true]);
  });

  it("checks a named approver's click again when its queued turn runs, and claims nothing once the policy has dropped them", async () => {
    const w = await world({ approvalPolicy: { mode: "named_approvers", approverUserIds: [other.id] } });
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), waiting = new Promise<void>((resolve) => { reached = resolve; });
    const { first, asked, card } = await pausedDelete(w);
    // A follow-up holds the thread's turn queue, so the click's resumed turn waits behind it while the policy changes.
    await first.stop();
    const held = await w.boot([{ text: "Still here." }], (call) => { if (call === 1) { reached(); return gate; } return undefined; });
    w.ask("anything else?", asked.threadId);
    await waiting;
    expect(await held.click(other, "approve", card)).toEqual({ outcome: "accepted" });
    expect((await held.host.reload({ version: 2, agents: [entry({ approvalPolicy: { mode: "named_approvers", approverUserIds: [] } })] }, "request")).outcome).toBe("applied");
    release();
    await waitFor(() => w.logs.some((line) => line["event"] === "workspace-approval-refused" && line["reason"] === "not-approver"), "the refusal");
    expect([(await w.rows())[0]?.decision, existsSync(join(asked.dir, "report.md"))]).toEqual(["pending", true]);
  });

  it("ends a resumed turn with its own refusal line when the approved call no longer matches its approval", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w);
    await w.pool.query(`update ${w.schema}.workspace_actions set args_sha256 = $1`, ["0".repeat(64)]);
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await waitFor(() => w.updates.at(-1)?.final === true, "the reply");
    expect(w.updates.at(-1)?.msg).toContain("no longer matches what was approved");
    expect(w.logs.some((line) => line["event"] === "workspace-approval-refused" && line["reason"] === "replay-refused")).toBe(true);
    expect([(await w.rows())[0]?.outcome, existsSync(join(asked.dir, "report.md"))]).toEqual(["replay-refused", true]);
  });

  it("closes an approved card as path-refused when its path no longer passes the fence, and leaves no other row", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w, [{ toolCalls: [{ name: "mastra_workspace_delete", input: { path: "report.md" } }] }, { text: "Kept it." }]);
    // After the card is shown, the file becomes a link into another room's folder.
    const elsewhere = roomDir(w.root, agentId, "chan-other");
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, "report.md"), "Synthetic other room.");
    rmSync(join(asked.dir, "report.md"));
    symlinkSync(join(elsewhere, "report.md"), join(asked.dir, "report.md"));
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    expect([(await w.rows()).map((one) => [one.target_path, one.decision, one.outcome]), existsSync(join(elsewhere, "report.md"))]).toEqual([[["report.md", "approved", "path-refused"]], true]);
  });

  it("asks for a card when the standing approval check fails, and logs the error's class only", async () => {
    const w = await world();
    await w.boot([roomSave("a.md")]);
    await w.pool.query(`alter table ${w.schema}.workspace_standing_approvals rename to standing_gone`);
    w.ask("save a");
    await w.cardAt(1, "a's card");
    const failed = w.logs.filter((line) => line["event"] === "workspace-approval-check-failed");
    expect([failed.length > 0, failed.every((line) => JSON.stringify(Object.keys(line).sort()) === JSON.stringify(["agentId", "errorClass", "event"]))]).toEqual([true, true]);
  });

  it("refuses a room save whose approved arguments drifted, and a replay of one already run even into the thread's own files, when a standing approval would let a new save skip its card", async () => {
    const w = await world();
    const room = roomDir(w.root, agentId, "chan-listed");
    // The other person's save is its host's first model call, so the next host's first call carries the same call id.
    const first = await w.boot([roomSave("b.md"), roomSave("a.md"), { text: "Saved a." }]);
    const thread = w.ask("save b", undefined, undefined, "chan-listed", other).dir;
    const b = await w.cardAt(1, "b's card");
    w.ask("save a");
    const a = await w.cardAt(2, "a's card");
    await w.pool.query(`update ${w.schema}.workspace_actions set args_sha256 = $1 where action_id = $2`, ["0".repeat(64), a.actionId]);
    // "Always in this room" writes the asker's rule before the drifted call is resumed; the call is refused all the same.
    const ended = async (replyId: string) => {
      await waitFor(() => w.updates.some((update) => update.messageId === replyId && update.final === true), "the resumed answer");
      expect(w.updates.filter((update) => update.messageId === replyId).at(-1)?.msg).toContain("no longer matches what was approved");
    };
    expect(await first.click(asker, "approve-room", a)).toEqual({ outcome: "accepted" });
    await ended(a.replyId);
    await first.stop();
    // The replay keeps b's call id but points it at the thread's own files, where a new save needs no card.
    const second = await w.boot([{ toolCalls: [{ name: write, input: { path: "b.md", content: "Replayed b." } }] }, { text: "Saved b twice." }]);
    expect(await second.click(other, "approve-room", b)).toEqual({ outcome: "accepted" });
    await ended(b.replyId);
    expect([w.refusals(), existsSync(join(room, "a.md")), readFileSync(join(room, "b.md"), "utf8"), existsSync(join(thread, "b.md"))]).toEqual([2, false, "Synthetic b.md.", false]);
    expect((await w.rows()).map((one) => [one.target_path, one.decision, one.outcome])).toEqual([["_room/b.md", "approved", "ok"], ["_room/a.md", "approved", "replay-refused"]]);
  });

  it("makes a new thread's folder 0700 on a first search, and keeps a same-step search's secret out of the run paused beside it", async () => {
    const w = await world();
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "notes.md"), `Synthetic notes.\ntoken ${token}\n`);
    await w.boot([{ toolCalls: [{ name: "mastra_workspace_grep", input: { pattern: "token", path: "../_room" } }, { name: "mastra_workspace_delete", input: { path: "gone.md" } }] }]);
    const asked = w.ask("search the room's notes");
    await waitFor(() => w.updates.some(w.cardOf), "the approval card");
    expect(statSync(asked.dir).mode & 0o777).toBe(0o700);
    const kept = await w.kept();
    expect([kept.includes("[redacted_secret]"), kept.includes(token)]).toEqual([true, false]);
  });

  it("closes a card the hourly sweep expired when it is clicked, keeps a folder a running turn has open and the room's folder however old they look", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w);
    await w.pool.query(`update ${w.schema}.workspace_actions set created_at = now() - interval '25 hours'`);
    await w.sweep();
    expect((await w.rows())[0]?.decision).toBe("expired");
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-expired" });
    expect(w.updates.at(-1)?.final).toBe(true);
    expect(w.cardOf(w.updates.at(-1)!)).toBe(false);
    expect(existsSync(join(asked.dir, "report.md"))).toBe(true);
    // A later turn in the thread is held at its first model call; its folder then looks 40 days old to the sweep.
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; }), waiting = new Promise<void>((resolve) => { reached = resolve; });
    await first.stop();
    await w.boot([{ text: "Still here." }], (call) => { if (call === 1) { reached(); return gate; } return undefined; });
    w.ask("are the files there?", asked.threadId);
    await waiting;
    // Beside it, in the same room, an old idle thread's folder and an old file in the room's folder.
    const room = roomDir(w.root, agentId, "chan-listed"), idle = join(roomRootDir(w.root, agentId, "chan-listed"), "0".repeat(32));
    for (const dir of [room, idle]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "kept.md"), "Synthetic kept."); }
    const old = new Date(Date.now() - 40 * 86_400_000);
    for (const path of [join(asked.dir, "report.md"), asked.dir, join(room, "kept.md"), room, join(idle, "kept.md"), idle]) utimesSync(path, old, old);
    await w.sweep();
    expect([existsSync(join(asked.dir, "report.md")), existsSync(join(room, "kept.md")), existsSync(idle)]).toEqual([true, true, false]);
    const answers = w.answered();
    release();
    await waitFor(() => w.answered() > answers, "the answer");
  });

  it("cards a save into this room's folder, shares it with the room's other threads only, and refuses any path into another room or through a link", async () => {
    const w = await world();
    const room = roomDir(w.root, agentId, "chan-listed"), otherRoom = roomDir(w.root, agentId, "chan-other");
    const otherThread = threadDir(w.root, agentId, "chan-other", "thread-elsewhere");
    for (const dir of [otherRoom, otherThread]) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "secret.md"), "Synthetic other room."); }
    const climb = `../../${roomKey("chan-other")}`;
    const agent = await w.boot([{ toolCalls: [
      // A climb into another room's folder or one of its threads, also by way of `../_room`.
      { name: write, input: { path: `${climb}/_room/climbed.md`, content: "x" } },
      { name: write, input: { path: `${climb}/${threadKey("chan-other", "thread-elsewhere")}/climbed.md`, content: "x" } },
      { name: write, input: { path: `../_room/${climb.slice(3)}/_room/climbed.md`, content: "x" } },
      // An absolute path, to another room or to this room's own folder.
      { name: write, input: { path: join(otherRoom, "absolute.md"), content: "x" } },
      { name: write, input: { path: join(room, "absolute.md"), content: "x" } },
      // A link in the thread's folder to another room, or to this room's folder: written as a thread path, it is neither.
      { name: write, input: { path: "link-other/linked.md", content: "x" } },
      { name: write, input: { path: "link-room/linked.md", content: "x" } },
      { name: "mastra_workspace_delete", input: { path: "link-other/secret.md" } },
      // Mastra reads `~` and a backslash as the home folder on every platform: refused as written, with no card.
      { name: write, input: { path: "~\\tilde.md", content: "x" } }, { name: "mastra_workspace_delete", input: { path: "~\\notes.md" } },
      { name: write, input: { path: "../_room/notes.md", content: "Synthetic room notes." } },
    ] }, { text: "Saved." },
    { toolCalls: [{ name: "mastra_workspace_list_files", input: { path: "../_room" } }, { name: read, input: { path: "../_room/notes.md" } }, { name: "workspace_post_file", input: { path: "../_room/notes.md" } }] }, { text: "This room keeps notes.md." },
    { toolCalls: [{ name: read, input: { path: "../_room/notes.md" } }] }, { text: "Nothing is saved here." }]);
    const asked = w.ask("save room notes");
    mkdirSync(asked.dir, { recursive: true });
    mkdirSync(room, { recursive: true });
    symlinkSync(otherRoom, join(asked.dir, "link-other"));
    symlinkSync(room, join(asked.dir, "link-room"));
    await waitFor(() => w.updates.some(w.cardOf), "the approval card");
    // The card shows the call's own content, the exact text it will save, under its question.
    expect(w.updates.filter(w.cardOf).map((one) => one.msg)).toEqual([[
      "Save `notes.md` (21 bytes) to this room's files? files-bot will be able to read it in every thread of this room. Only the person who asked can decide. Expires in 24 hours.",
      "",
      "Content:\n```text\nSynthetic room notes.\n```",
      "",
      "Approve once: Only this save.",
      "Approve for this thread: Lets me save new files and folders to this room's files for your questions in this thread without asking again, for 24 hours. Changing a file that is already there still asks.",
      "Always in this room: Lets me save new files and folders to this room's files for your questions in any thread of this room without asking again, until you mention me in this room and say \"stop saving without asking\". Changing a file that is already there still asks.",
    ].join("\n")]);
    expect(existsSync(join(room, "notes.md"))).toBe(false);
    const pending = (await w.rows()).find((one) => one.decision === "pending");
    expect(await agent.click(asker, "approve", { actionId: String(pending?.action_id), replyId: String(pending?.reply_id) })).toEqual({ outcome: "accepted" });
    await waitFor(() => w.updates.at(-1)?.final === true, "the resumed answer");
    const refusals = (await w.rows()).map((one) => [one.target_path, one.decision, one.outcome]).sort();
    expect(refusals).toEqual([...Array.from({ length: 10 }, () => ["", "not-needed", "path-refused"]), ["_room/notes.md", "approved", "ok"]]);
    expect(readFileSync(join(room, "notes.md"), "utf8")).toBe("Synthetic room notes.");
    const strays = [join(otherRoom, "climbed.md"), join(otherThread, "climbed.md"), join(otherRoom, "absolute.md"), join(room, "absolute.md"), join(otherRoom, "linked.md"), join(room, "linked.md")];
    expect([...strays.map((path) => existsSync(path)), existsSync(join(otherRoom, "secret.md"))]).toEqual([...strays.map(() => false), true]);
    // A second thread in the same room reads the room's folder freely; a conversation in another room cannot see it.
    const cards = w.updates.filter(w.cardOf).length;
    const before = w.answered();
    w.ask("what files are saved here?");
    await waitFor(() => w.answered() > before, "the same room's answer");
    expect(JSON.stringify(agent.prompts.at(-1))).toContain("Synthetic room notes.");
    w.ask("what files are saved here?", undefined, undefined, "chan-other");
    await waitFor(() => w.answered() > before + 1, "the other room's answer");
    expect(JSON.stringify(agent.prompts.at(-1))).not.toContain("Synthetic room notes.");
    expect(w.updates.filter(w.cardOf).length).toBe(cards);
    const last = (await w.rows()).slice(-4).map((one) => [one.tool_name, one.target_path, one.decision, one.outcome]);
    // The same room's three calls run side by side, in any order; the other room's read finds no such file there.
    expect([...last.slice(0, 3).map((one) => one.slice(0, 3)).sort(), last[3]]).toEqual([
      ["mastra_workspace_list_files", "_room", "not-needed"], [read, "_room/notes.md", "not-needed"], ["workspace_post_file", "_room/notes.md", "not-needed"], [read, "_room/notes.md", "not-needed", "error"],
    ]);
  });

  it("holds a room's folder and its threads together to one byte limit, for every write and every replacement of an edit, and still lets a file near it be replaced", async () => {
    // A file counts the disk blocks it takes (paths.ts folderUse), so the sizes are whole 4 KiB pages; a small file takes one.
    const page = 4096;
    const w = await world({}, { settings: { maxBytes: 16 * page, maxReadBytes: 10 * 1024 * 1024 } });
    // The room's folder already holds 4 of the 16 pages the threads in that room share.
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "held.txt"), "h".repeat(4 * page));
    await w.boot([
      { toolCalls: [{ name: write, input: { path: "big.txt", content: "a".repeat(8 * page) } }] },
      // 15 pages once the old big.txt's 8 are out; counting them too would make it 23.
      { toolCalls: [{ name: write, input: { path: "big.txt", content: "b".repeat(11 * page) } }] },
      // 10 bytes, which take a page of their own: the room is then full.
      { toolCalls: [{ name: write, input: { path: "small.txt", content: "x".repeat(10) } }] },
      // Fits the thread's own files, but not the room's: 20 bytes past its limit.
      { toolCalls: [{ name: write, input: { path: "extra.txt", content: "e".repeat(20) } }] },
      // One edit, ten replacements of 500 bytes each: 5,000 bytes, more than the page the file takes now, though one replacement's would fit.
      { toolCalls: [{ name: "mastra_workspace_edit_file", input: { path: "small.txt", old_string: "x", new_string: "y".repeat(500), replace_all: true } }] },
      { text: "Done." },
    ]);
    const asked = w.ask("fill the folder");
    await waitFor(() => w.answered() === 1, "the answer");
    expect([statSync(join(asked.dir, "big.txt")).size, statSync(join(asked.dir, "small.txt")).size, existsSync(join(asked.dir, "extra.txt"))]).toEqual([11 * page, 10, false]);
    expect((await w.rows()).map((row) => row.outcome)).toEqual(["ok", "ok", "ok", "quota-exceeded", "quota-exceeded"]);
  });

  it("sizes an edit that splits a character's UTF-16 pair by the bytes it would write, and refuses it past the room's limit", async () => {
    const w = await world({}, { settings: { maxBytes: 1_024, maxReadBytes: 10 * 1024 * 1024 } });
    const faces = "\uD83D\uDE00".repeat(20);
    await w.boot([
      { toolCalls: [{ name: write, input: { path: "faces.txt", content: faces } }] },
      // 80 bytes now. Each high half becomes 50 bytes and leaves its low half as three: 1,060 bytes in all,
      // past the 1,024-byte limit, though adding up each replacement's bytes says 1,020.
      { toolCalls: [{ name: "mastra_workspace_edit_file", input: { path: "faces.txt", old_string: "\uD83D", new_string: "a".repeat(50), replace_all: true } }] },
      { text: "Done." },
    ]);
    const asked = w.ask("split the faces");
    await waitFor(() => w.answered() === 1, "the answer");
    expect(readFileSync(join(asked.dir, "faces.txt"), "utf8") === faces).toBe(true);
    expect((await w.rows()).map((row) => row.outcome)).toEqual(["ok", "quota-exceeded"]);
  });

  it("records an edit Mastra would not make as refused with no bytes, refuses a read of a file over the read limit, and a search skips it", async () => {
    const w = await world({}, { settings: { maxBytes: 4 * 1024 * 1024, maxReadBytes: 1024 * 1024 } });
    const agent = await w.boot([
      { toolCalls: [{ name: write, input: { path: "twice.txt", content: "a a" } }] },
      // "a" is there twice and replace_all is off: Mastra answers with a message and changes nothing.
      { toolCalls: [{ name: "mastra_workspace_edit_file", input: { path: "twice.txt", old_string: "a", new_string: "b" } }] },
      { toolCalls: [{ name: read, input: { path: "huge.txt" } }] },
      { toolCalls: [{ name: "mastra_workspace_grep", input: { pattern: "needle" } }] },
      { text: "Done." },
    ]);
    const asked = w.ask("edit, read and search");
    mkdirSync(asked.dir, { recursive: true });
    writeFileSync(join(asked.dir, "huge.txt"), `needle ${"h".repeat(1024 * 1024)}`);
    await waitFor(() => w.answered() === 1, "the answer");
    expect(readFileSync(join(asked.dir, "twice.txt"), "utf8")).toBe("a a");
    expect((await w.rows()).map((row) => [row.tool_name, row.outcome, row.bytes])).toEqual([[write, "ok", "3"], ["mastra_workspace_edit_file", "edit-refused", null], [read, "too-large", null], ["mastra_workspace_grep", "ok", null]]);
    const sent = JSON.stringify(agent.prompts.at(-1));
    expect(sent).toContain("Refused: this file is larger than 1 MiB, too large to read or search.");
    expect(sent).not.toContain("huge.txt:1");
  });

  // Run as root, the folder below stays readable, so there is nothing to refuse.
  it.skipIf(process.getuid?.() === 0)("refuses a save when part of the room's files cannot be read to size them, rather than counting that part as empty", async () => {
    const w = await world({}, { settings: { maxBytes: 1_024, maxReadBytes: 10 * 1024 * 1024 } });
    const locked = join(roomDir(w.root, agentId, "chan-listed"), "locked");
    mkdirSync(locked, { recursive: true });
    // Counted, 900 and 200 pass the 1,024-byte limit; counted as empty, the save would fit.
    writeFileSync(join(locked, "held.txt"), "h".repeat(900));
    chmodSync(locked, 0o000);
    cleanups.push(() => { chmodSync(locked, 0o700); return Promise.resolve(); });
    const agent = await w.boot([{ toolCalls: [{ name: write, input: { path: "more.txt", content: "m".repeat(200) } }] }, { text: "Not saved." }]);
    const asked = w.ask("save more");
    await waitFor(() => w.answered() === 1, "the answer");
    expect([existsSync(join(asked.dir, "more.txt")), (await w.rows()).map((row) => row.outcome)]).toEqual([false, ["quota-unreadable"]]);
    expect(JSON.stringify(agent.prompts.at(-1))).toContain("Refused: this room's files could not all be read to check their storage limit, so nothing was saved.");
  });

  it("pulls a text attachment in redacted, writes the access ledger for each pull and post, and saves nothing it cannot ledger", async () => {
    const w = await world();
    const steps: Step[] = [];
    const agent = await w.boot(steps);
    const asked = w.ask("keep this config", undefined, { name: "config.txt", type: "text/plain", bytes: Buffer.from(`Synthetic config.\ntoken ${token}\nowner ${email}\n`) });
    mkdirSync(asked.dir, { recursive: true });
    writeFileSync(join(asked.dir, "existing.txt"), "Synthetic existing.");
    const ids = { messageId: asked.messageId, fileId: asked.fileId };
    const calls = [{ name: pull, input: { ...ids, path: "." } }, { name: pull, input: { ...ids, path: "../_room/pulled.txt" } }, { name: pull, input: { ...ids, path: "existing.txt/child.md" } }, { name: pull, input: { ...ids, path: "config.txt" } }, { name: "workspace_post_file", input: { path: "config.txt" } }];
    steps.push(...calls.map((call) => ({ toolCalls: [call] })), { text: "Kept." }, { toolCalls: [{ name: pull, input: { ...ids, path: "second.txt" } }] }, { text: "Not kept." });
    await waitFor(() => w.answered() === 1, "the first answer");
    w.ledger.down = true;
    w.ask("keep it again", asked.threadId);
    await waitFor(() => w.answered() === 2, "the second answer");
    const saved = readFileSync(join(asked.dir, "config.txt"), "utf8");
    expect(saved).toContain("Synthetic config.");
    expect([saved.includes(token), saved.includes(email), existsSync(join(asked.dir, "second.txt")), existsSync(join(roomDir(w.root, agentId, "chan-listed"), "pulled.txt"))]).toEqual([false, false, false, false]);
    expect((await w.rows()).map((row) => [row.tool_name, row.target_path, row.outcome])).toEqual([
      [pull, "", "path-refused"], [pull, "", "path-refused"], [pull, "existing.txt/child.md", "error"], [pull, "config.txt", "ok"], ["workspace_post_file", "config.txt", "error"], [pull, "", "error"],
    ]);
    const ledger = (await w.pool.query<{ tool: string; record_id: string | null; outcome: string }>(`select tool, record_id, outcome from ${w.schema}.agent_core_access_ledger`)).rows;
    expect(ledger.map((row) => [row.tool, row.record_id, row.outcome]).sort()).toEqual([["workspace_post_file", null, "error"], [pull, asked.fileId, "ok"], [pull, asked.fileId, "ok"]]);
    const sent = JSON.stringify(agent.prompts);
    expect(sent).toContain("The file could not be saved.");
    expect(sent).toContain("The access ledger could not record this read");
    for (const one of [w.root, token, email]) expect(sent + await w.kept()).not.toContain(one);
  });
  it("lets a room-folder save skip its card only under the asker's standing approval for that conversation or room, until withdrawn; a delete always asks", async () => {
    const w = await world();
    const agent = await w.boot([roomSave("a.md"), { text: "Saved a." }, roomSave("b.md"), { text: "Saved b." }, roomSave("c.md"), { text: "Saved c." },
      roomSave("d.md"), { toolCalls: [{ name: "mastra_workspace_delete", input: { path: "../_room/d.md" } }] }, { text: "Kept d." },
      roomSave("e.md"), roomSave("f.md"), { toolCalls: [{ name: "workspace_withdraw_room_approval", input: {} }] }, roomSave("g.md")]);
    const { settled, cardAt: card } = w;
    // "Approve for this thread": the next save in that thread runs at once; one in another thread of the room asks.
    const first = w.ask("save a");
    const four = ["Approve once", "Approve for this thread", "Always in this room", "Deny"];
    const a = await card(1, "the first card");
    expect(a.buttons).toEqual(four);
    expect(await agent.click(asker, "approve-thread", a)).toEqual({ outcome: "accepted" });
    await settled(a.replyId);
    const before = w.answered();
    w.ask("save b", first.threadId);
    await waitFor(() => w.answered() > before, "b saved");
    expect(w.cards()).toBe(1);
    // "Always in this room": a save in any thread of this room runs at once, but a delete there still asks, with two buttons.
    w.ask("save c");
    const c = await card(2, "the second card");
    expect(await agent.click(asker, "approve-room", c)).toEqual({ outcome: "accepted" });
    await settled(c.replyId);
    w.ask("save d, then delete it");
    const d = await card(3, "the delete card");
    expect(d.buttons).toEqual(["Approve", "Deny"]);
    expect(await agent.click(asker, "approve-room", d)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "deny", d)).toEqual({ outcome: "accepted" });
    await settled(d.replyId);
    // Never another room or another person; and once withdrawn, the next save asks again.
    w.ask("save e", undefined, undefined, "chan-other");
    await card(4, "the other room's card");
    w.ask("save f", undefined, undefined, "chan-listed", other);
    await card(5, "the other person's card");
    w.ask("stop saving without asking, then save g");
    await card(6, "the card after withdrawing");
    const room = roomDir(w.root, agentId, "chan-listed");
    expect(["a.md", "b.md", "c.md", "d.md", "f.md", "g.md"].map((name) => existsSync(join(room, name)))).toEqual([true, true, true, true, false, false]);
    expect(existsSync(join(roomDir(w.root, agentId, "chan-other"), "e.md"))).toBe(false);
    const rules = (await w.pool.query<{ standing_id: string; scope: string; thread_id: string | null; expires: boolean; withdrawn: string | null }>(`select standing_id, scope, thread_id, expires_at is not null as expires, withdrawn_reason as withdrawn from ${w.schema}.workspace_standing_approvals order by created_at`)).rows;
    expect(rules.map((one) => [one.scope, one.thread_id, one.expires, one.withdrawn])).toEqual([["thread", first.threadId, true, "user-withdrawn"], ["room", null, false, "user-withdrawn"]]);
    expect((await w.rows()).map((one) => [one.tool_name, one.target_path, one.decision, one.outcome, one.standing_approval_id])).toEqual([
      [write, "_room/a.md", "approved", "ok", null], [write, "_room/b.md", "standing", "ok", rules[0]?.standing_id], [write, "_room/c.md", "approved", "ok", null],
      [write, "_room/d.md", "standing", "ok", rules[1]?.standing_id], ["mastra_workspace_delete", "_room/d.md", "denied", "denied", null],
      [write, "_room/e.md", "pending", null, null], [write, "_room/f.md", "pending", null, null],
      ["workspace_withdraw_room_approval", "", "not-needed", "ok", null], [write, "_room/g.md", "pending", null, null],
    ]);
    expect(w.logs.filter((line) => line["event"] === "workspace-action" && line["decision"] === "standing").map((line) => line["standingApprovalId"])).toEqual([rules[0]?.standing_id, rules[1]?.standing_id]);
  });

  it("with roomSaves allow, saves to the room's folder without a card and says so, but still asks before any delete", async () => {
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "allow" } }, { settings: { maxBytes: 1_024, maxReadBytes: 10 * 1024 * 1024 } });
    const agent = await w.boot([{ toolCalls: [{ name: write, input: { path: "../_room/p.md", content: "Synthetic p." } }] }, { toolCalls: [{ name: "mastra_workspace_delete", input: { path: "../_room/p.md" } }] }, { text: "Removed p." },
      { toolCalls: [{ name: "workspace_withdraw_room_approval", input: {} }] }, roomSave("q.md"), { text: "Saved q." }, roomSave("big.md", "b".repeat(1_100)), { text: "Too big." }]);
    w.ask("save p, then delete it");
    await waitFor(() => w.cards() === 1, "the delete card");
    const card = await w.pendingCard();
    expect(card.buttons).toEqual(["Approve", "Deny"]);
    expect(existsSync(join(roomDir(w.root, agentId, "chan-listed"), "p.md"))).toBe(true);
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await waitFor(() => w.updates.some((update) => update.messageId === card.replyId && update.final === true), "the resumed answer");
    expect(existsSync(join(roomDir(w.root, agentId, "chan-listed"), "p.md"))).toBe(false);
    // Asked to stop saving without asking, it says the policy still lets saves run; and the next save does.
    w.ask("stop saving without asking, then save q");
    await waitFor(() => w.logs.some((line) => line["event"] === "token-agent-answer-posted" && line["replyId"] !== card.replyId), "q saved");
    expect(JSON.stringify(agent.prompts.at(-1))).toContain("No standing approvals of yours were active. This agent's administrator policy lets saves to this room's files run without asking; deleting a file still asks for approval.");
    expect([w.cards(), existsSync(join(roomDir(w.root, agentId, "chan-listed"), "q.md"))]).toEqual([1, true]);
    // A save the policy waived that would pass the room's byte limit is recorded with that waiver.
    const before = w.answered();
    w.ask("save big");
    await waitFor(() => w.answered() > before, "big refused");
    expect((await w.rows()).map((one) => [one.tool_name, one.decision, one.outcome])).toEqual([[write, "policy", "ok"], ["mastra_workspace_delete", "approved", "ok"], ["workspace_withdraw_room_approval", "not-needed", "ok"], [write, "policy", "ok"], [write, "policy", "quota-exceeded"]]);
    expect(w.logs.some((line) => line["event"] === "workspace-action" && line["decision"] === "policy")).toBe(true);
  });

  it("tells the model a room save that ran after a click was approved by that click, and says nothing of approval on a thread save or read", async () => {
    const w = await world();
    const agent = await w.boot([{ toolCalls: [{ name: write, input: { path: "t.md", content: "Synthetic t." } }] }, { toolCalls: [{ name: read, input: { path: "t.md" } }] }, roomSave("a.md"), { text: "Saved a." }]);
    w.ask("save t, read it, then save a to the room");
    const card = await w.cardAt(1, "the room save card");
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    expect(approvals(agent.prompts.at(-1))).toEqual([[write, undefined], [read, undefined], [write, "approved-by-click"]]);
  });

  it("tells the model a room save a standing approval or the policy let run was allowed that way, and says nothing on a thread save or read or a save refused for size", async () => {
    const standing = await world();
    const first = await standing.boot([roomSave("a.md"), { text: "Saved a." }, roomSave("b.md"), { text: "Saved b." }]);
    const asked = standing.ask("save a");
    const card = await standing.cardAt(1, "the first card");
    expect(await first.click(asker, "approve-thread", card)).toEqual({ outcome: "accepted" });
    await standing.settled(card.replyId);
    const before = standing.answered();
    standing.ask("save b", asked.threadId);
    await waitFor(() => standing.answered() > before, "b saved");
    expect([standing.cards(), approvals(first.prompts.at(-1)).at(-1)]).toEqual([1, [write, "standing-approval"]]);
    // Three 4 KiB pages: p.md and t.md take one each, and big.md's 5,000 bytes do not fit the last (paths.ts folderUse).
    const policy = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "allow" } }, { settings: { maxBytes: 3 * 4096, maxReadBytes: 10 * 1024 * 1024 } });
    const second = await policy.boot([roomSave("p.md"), { toolCalls: [{ name: write, input: { path: "t.md", content: "Synthetic t." } }] }, { toolCalls: [{ name: read, input: { path: "t.md" } }] }, roomSave("big.md", "b".repeat(5_000)), { text: "Saved p." }]);
    policy.ask("save p to the room, save t, read it, then save big to the room");
    await waitFor(() => policy.answered() > 0, "p saved");
    expect([policy.cards(), approvals(second.prompts.at(-1))]).toEqual([0, [[write, "policy"], [write, undefined], [read, undefined], [write, undefined]]]);
    expect((await policy.rows()).map((one) => [one.decision, one.outcome])).toEqual([["policy", "ok"], ["not-needed", "ok"], ["not-needed", "ok"], ["policy", "quota-exceeded"]]);
  });

  it("asks for a card before replacing a file the room's folder already holds, even when its policy lets new room saves run without asking", async () => {
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "allow" } });
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "handbook.md"), "Synthetic handbook.");
    await w.boot([roomSave("new.md"), { toolCalls: [{ name: write, input: { path: "../_room/handbook.md", content: "" } }] }]);
    w.ask("save new, then clear the handbook");
    await w.cardAt(1, "the replace card");
    expect([readFileSync(join(room, "new.md"), "utf8"), readFileSync(join(room, "handbook.md"), "utf8")]).toEqual(["Synthetic new.md.", "Synthetic handbook."]);
    expect((await w.rows()).map((row) => [row.target_path, row.decision, row.outcome])).toEqual([["_room/new.md", "policy", "ok"], ["_room/handbook.md", "pending", null]]);
  });

  it("ends a standing approval for the room for good as soon as the policy no longer names the person who gave it", async () => {
    const w = await world();
    const agent = await w.boot([roomSave("a.md"), { text: "Saved a." }, roomSave("b.md"), { text: "Saved b." }, roomSave("c.md"), { text: "Saved c." }, roomSave("d.md")]);
    const policy = async (version: number, approverUserIds: string[]) => { expect((await agent.host.reload({ version, agents: [entry({ approvalPolicy: { mode: "named_approvers", approverUserIds } })] }, "request")).outcome).toBe("applied"); };
    // The asker's own "Always in this room", under the default asker policy.
    w.ask("save a");
    const a = await w.cardAt(1, "a's card");
    expect(await agent.click(asker, "approve-room", a)).toEqual({ outcome: "accepted" });
    await w.settled(a.replyId);
    // Named approvers now: the asker's own rule no longer counts; the named approver's does, until they are dropped.
    await policy(2, [other.id]);
    w.ask("save b");
    const b = await w.cardAt(2, "b's card");
    expect(await agent.click(other, "approve-room", b)).toEqual({ outcome: "accepted" });
    await w.settled(b.replyId);
    const before = w.answered();
    w.ask("save c");
    await waitFor(() => w.answered() > before, "c saved");
    expect(w.cards()).toBe(2);
    // Dropped, then named again: their rule stays ended, so the next save still asks.
    await policy(3, []);
    await policy(4, [other.id]);
    w.ask("save d");
    await w.cardAt(3, "d's card");
    expect((await w.rows()).map((one) => [one.target_path, one.decision, one.outcome])).toEqual([["_room/a.md", "approved", "ok"], ["_room/b.md", "approved", "ok"], ["_room/c.md", "standing", "ok"], ["_room/d.md", "pending", null]]);
    const rules = (await w.pool.query<{ reason: string | null }>(`select withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals where withdrawn_at is not null order by created_at`)).rows;
    expect([rules.map((one) => one.reason), w.logs.filter((line) => line["event"] === "workspace-standing-withdrawn").map((line) => line["reason"])]).toEqual([["approver-dropped", "approver-dropped"], ["approver-dropped", "approver-dropped"]]);
  });

  it("ends a click's room rule when its approver is dropped and named again while the click is being claimed", async () => {
    const w = await world({ approvalPolicy: { mode: "named_approvers", approverUserIds: [other.id] } });
    const agent = await w.boot([roomSave("a.md"), { text: "Saved a." }]);
    const policy = async (version: number, approverUserIds: string[]) => { expect((await agent.host.reload({ version, agents: [entry({ approvalPolicy: { mode: "named_approvers", approverUserIds } })] }, "request")).outcome).toBe("applied"); };
    // Both reloads land after the turn checked the approver and before it writes the rule, so the drop's prune finds none.
    const decide = w.actions.decide.bind(w.actions);
    w.actions.decide = async (...args: Parameters<typeof decide>) => { w.actions.decide = decide; await policy(2, []); await policy(3, [other.id]); return decide(...args); };
    const asked = w.ask("save a");
    const a = await w.cardAt(1, "a's card");
    expect(await agent.click(other, "approve-room", a)).toEqual({ outcome: "accepted" });
    await w.settled(a.replyId);
    const rules = (await w.pool.query<{ reason: string | null }>(`select withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals`)).rows;
    const withdrawn = w.logs.filter((line) => line["event"] === "workspace-standing-withdrawn").map((line) => line["reason"]);
    const active = await w.actions.activeStanding({ agentId, roomId: "chan-listed", threadId: asked.threadId, requesterUserId: asker.id, policy: { mode: "named_approvers", approverUserIds: [other.id] }, kind: "room-save" });
    expect([rules.map((one) => one.reason), withdrawn, active]).toEqual([["approver-dropped"], ["approver-dropped"], undefined]);
  });
});

describe.skipIf(url === undefined)("the shared approval card and what files an agent's zone allows", () => {
  it("honours a click only within the choices its card offered and its subject allows now, and makes no rule otherwise", async () => {
    const w = await world();
    const { first, card } = await pausedDelete(w, [{ toolCalls: [{ name: "mastra_workspace_delete", input: { path: "report.md" } }] }, { text: "Deleted." }]);
    // A delete's card offered Approve and Deny only: a client that sends "always in this room" anyway wins nothing.
    expect(await first.click(asker, "approve-room", card)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    // Nor once the row claims more was offered: the delete's own subject still allows once only.
    await w.pool.query(`update ${w.schema}.workspace_actions set offered_scopes = 'once-thread-room' where action_id = $1`, [card.actionId]);
    expect(await first.click(asker, "approve-room", card)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    const standing = await w.pool.query(`select 1 from ${w.schema}.workspace_standing_approvals`);
    expect([standing.rowCount, (await w.rows()).map((row) => row.decision)]).toEqual([0, ["pending"]]);
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    expect((await w.rows()).map((row) => [row.decision, row.outcome])).toEqual([["approved", "ok"]]);
  });

  it("keeps an agent's files to its threads' own folders under a zone that keeps room text away, and gives it none once the zone no longer holds", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    // Memory on, rooms none (the default): the zone's connectors never get room text.
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const w = await world({}, { connectors, extra: { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } } });
    const agent = await w.boot([
      { toolCalls: [{ name: write, input: { path: "notes.md", content: "Synthetic notes." } }, { name: write, input: { path: "../_room/shared.md", content: "Synthetic shared." } }] }, { text: "Saved the notes." },
      roomSave("shared.md"), { text: "Not shared." },
      { text: "Nothing to do." },
      { text: "Unzoned files are back." },
    ]);
    const asked = w.ask("save some notes");
    await waitFor(() => w.answered() === 1, "the first answer");
    const listed = (call: number) => Object.keys(Object.fromEntries((agent.tools[call] as { name: string }[] | undefined ?? []).map((tool) => [tool.name, true])));
    // Its thread's own folder works with no card; the room's folder is outside, and nothing pulls room text in.
    expect(listed(0)).toEqual(expect.arrayContaining([write, "workspace_post_file"]));
    expect(listed(0)).not.toContain(pull);
    expect(listed(0)).not.toContain("workspace_withdraw_room_approval");
    expect([readFileSync(join(asked.dir, "notes.md"), "utf8"), existsSync(roomDir(w.root, agentId, "chan-listed")), w.cards()]).toEqual(["Synthetic notes.", false, 0]);
    expect((await w.rows()).map((row) => [row.tool_name, row.target_path, row.outcome]).sort()).toEqual([[write, "", "path-refused"], [write, "notes.md", "ok"]]);
    // Rooms thread: its connectors may see this thread's text, so it may pull a file posted here, but the room's folder
    // holds other conversations' text and stays outside.
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "thread")).toMatchObject({ ok: true });
    w.ask("share the notes with the room", asked.threadId);
    await waitFor(() => w.answered() === 2, "the second answer");
    expect(listed(2)).toEqual(expect.arrayContaining([write, "workspace_post_file", pull]));
    expect(listed(2)).not.toContain("workspace_withdraw_room_approval");
    expect([existsSync(roomDir(w.root, agentId, "chan-listed")), w.cards(), (await w.rows()).at(-1)?.outcome]).toEqual([false, 0, "path-refused"]);
    // Dropping --memory on the declared zone still withholds every file tool (files: "none").
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog")).toMatchObject({ ok: true });
    w.ask("anything saved?", asked.threadId);
    await waitFor(() => w.answered() === 3, "the third answer");
    expect(listed(4).filter((name) => name.startsWith("mastra_workspace_") || name.startsWith("workspace_"))).toEqual([]);
    // Unzoning moves the connector to the per-answer data guard (ADR 0083), restoring full working-file access.
    expect(await command("unzone", "--zone", "zone-one")).toMatchObject({ ok: true });
    w.ask("check unzoned files", asked.threadId);
    await waitFor(() => w.answered() === 4, "the fourth answer");
    expect(listed(5)).toEqual(expect.arrayContaining([write, "workspace_post_file", pull, "workspace_withdraw_room_approval"]));
  });

  /** An agent that carries a connector, with the room's folder in reach and a policy that would let room saves skip a card. */
  const connectorWorld = async (conversation = false) => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    const { command } = fixture;
    expect(await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    // Memory and listed rooms: the zone gives the agent the room's folder, as an agent without a connector has it.
    expect(await command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "listed")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    return world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "allow", ...(conversation && { connectorWorkspaceApproval: "conversation" }) } }, { connectors, uploads: true, extra: { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } } });
  };
  const postOf = (path: string): Step => ({ toolCalls: [{ name: "workspace_post_file", input: { path } }] });
  /** What the newest model call was given back by one tool. */
  const resultOf = (agent: { prompts: unknown[] }, tool: string): unknown => (agent.prompts.at(-1) as { role: string; content: unknown }[])
    .flatMap((message) => message.role === "tool" && Array.isArray(message.content) ? message.content as { toolName: string; output?: { value?: unknown } }[] : [])
    .find((part) => part.toolName === tool)?.output?.value;

  it("keeps a connector grant for new files across reload, but asks again for an overwrite and recalled private data", async () => {
    const w = await connectorWorld(true);
    const done = { text: "Done." };
    const agent = await w.boot([roomSave("one.md"), done, roomSave("two.md"), done, roomSave("elsewhere.md"), done, roomSave("one.md"), done, roomSave("three.md")]);
    const { threadId } = w.ask("save one");
    const first = await w.cardAt(1, "first save");
    expect(first.buttons).toEqual(["Approve once", "Approve for this thread", "Deny"]);
    expect(await agent.click(asker, "approve-room", first)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve-thread", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    expect((await agent.host.reload({ ...agent.host.registry(), version: 2 }, "request")).outcome).toBe("applied");
    const before = w.answered();
    w.ask("save two", threadId);
    await waitFor(() => w.answered() > before, "second save");
    expect((await w.rows()).map(row => [row.decision, row.outcome])).toEqual([["approved", "ok"], ["standing", "ok"]]);
    w.ask("new thread");
    const elsewhere = await w.cardAt(2, "a different conversation");
    expect(elsewhere.buttons).toEqual(first.buttons);
    expect(await agent.click(asker, "approve", elsewhere)).toEqual({ outcome: "accepted" });
    await w.settled(elsewhere.replyId);
    w.ask("replace one", threadId);
    const overwrite = await w.cardAt(3, "overwrite");
    expect(overwrite.buttons).toEqual(["Approve", "Deny"]);
    expect(await agent.click(asker, "deny", overwrite)).toEqual({ outcome: "accepted" });
    await w.settled(overwrite.replyId);
    await postgresTaintStore(w.pool, w.schema).record("thread", agentId, tokenMemoryThread(agentId, threadId), ["catalog"], false);
    w.ask("save three", threadId);
    const guarded = await w.cardAt(4, "private data consent");
    expect(guarded.buttons).toEqual(["Approve", "Deny"]);
    expect(await agent.click(asker, "approve-thread", guarded)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect((await w.actions.find({ agentId, roomId: "chan-listed", actionId: guarded.actionId, replyId: guarded.replyId }, 24))?.subjectKind).toBe("data-guard");
  });

  it("asks once to create shared folders even with a thread grant and reuses it inside the existing folder", async () => {
    const w = await connectorWorld(true);
    const done = { text: "Done." };
    const agent = await w.boot([roomSave("one.md"), done, roomSave("new/deeper/two.md"), done, roomSave("new/deeper/three.md"), done]);
    const { threadId } = w.ask("save one");
    const first = await w.cardAt(1, "first save");
    expect(w.updates.find(w.cardOf)?.msg).toContain('mention me in this room and say "stop saving without asking"');
    expect(await agent.click(asker, "approve-thread", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    w.ask("save two", threadId);
    const nested = await w.cardAt(2, "missing parent folder");
    expect(nested.buttons).toEqual(["Approve", "Deny"]);
    expect(await agent.click(asker, "approve-thread", nested)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve", nested)).toEqual({ outcome: "accepted" });
    await w.settled(nested.replyId);
    const before = w.answered();
    w.ask("save three", threadId);
    await waitFor(() => w.answered() > before, "save in an existing folder");
    expect((await w.rows()).map(row => [row.decision, row.outcome])).toEqual([["approved", "ok"], ["approved", "ok"], ["standing", "ok"]]);
  });

  it("cards every room save and posted file of an agent that carries a connector once only, never waived by its policy or a standing approval, and ends its room-save approvals at start-up", async () => {
    const w = await connectorWorld();
    // The asker gave "always in this room" before the connector came.
    const earlier = await w.actions.createStanding({ agentId, roomId: "chan-listed", threadId: "thread-before", requesterUserId: asker.id, approverUserId: asker.id, scope: "room", kind: "room-save" }, 24);
    const agent = await w.boot([roomSave("a.md"), postOf("../_room/a.md"), { text: "Posted a." }]);
    const withdrawn = (await w.pool.query<{ standing_id: string; reason: string | null }>(`select standing_id, withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals`)).rows;
    expect(withdrawn).toEqual([{ standing_id: earlier, reason: "policy-changed" }]);
    expect(w.logs.filter((line) => line["event"] === "workspace-standing-withdrawn")).toEqual([{ event: "workspace-standing-withdrawn", agentId, roomId: "chan-listed", standingApprovalId: earlier, scope: "room", reason: "policy-changed" }]);
    w.ask("save a to the room, then post it here");
    const save = await w.cardAt(1, "the room save card");
    expect(save.buttons).toEqual(["Approve", "Deny"]);
    expect(await agent.click(asker, "approve-room", save)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve", save)).toEqual({ outcome: "accepted" });
    // The resumed run posts next, and that pauses on its own once-only card naming the room's file.
    await waitFor(() => w.logs.filter((line) => line["event"] === "workspace-approval-requested").length === 2, "the post card");
    const posted = await w.pendingCard();
    expect(posted.buttons).toEqual(["Approve", "Deny"]);
    expect(w.updates.filter(w.cardOf).at(-1)?.msg).toBe("Post `a.md` (15 bytes) from this room's files into this thread? Only the person who asked can decide. Expires in 24 hours.");
    expect(await agent.click(asker, "approve-thread", posted)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve", posted)).toEqual({ outcome: "accepted" });
    await waitFor(() => w.updates.some((update) => update.messageId === posted.replyId && update.final === true), "the posted answer");
    const rows = await w.rows();
    expect(rows.map((row) => [row.tool_name, row.target_path, row.decision, row.outcome])).toEqual([[write, "_room/a.md", "approved", "ok"], ["workspace_post_file", "_room/a.md", "approved", "ok"]]);
    expect((await w.pool.query(`select 1 from ${w.schema}.workspace_standing_approvals where withdrawn_at is null`)).rowCount).toBe(0);
    // The model is told the post ran on a click; the approved row is spent, so a replay of it is refused.
    expect(resultOf(agent, "workspace_post_file")).toMatchObject({ path: "_room/a.md", approval: "approved-by-click" });
    expect(w.uploads).toEqual(["a.md"]);
    const spent = rows[1];
    expect(await w.actions.consumeApproved(agentId, String(spent?.run_id), String(spent?.tool_call_id), String(spent?.args_sha256))).toEqual({ status: "refused" });
  });

  it("names a posted file's size on its card, opens no card for a file that is missing or a link, and never says the policy skips cards", async () => {
    const w = await connectorWorld();
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true, mode: 0o700 });
    writeFileSync(join(room, "kept.md"), "Synthetic kept.");
    symlinkSync("kept.md", join(room, "link.md"));
    const agent = await w.boot([postOf("../_room/missing.md"), postOf("../_room/link.md"), { toolCalls: [{ name: "workspace_withdraw_room_approval", input: {} }] }, { text: "Saves ask first." }]);
    const unprepared = "This action could not be prepared for approval, so nothing ran.";
    const closed = () => w.updates.filter((update) => update.final === true && update.msg.includes(unprepared)).length;
    // Each post is read before its card is written: nothing to read, or a link in its place, closes it with no row.
    for (const [count, text] of [[1, "post the missing file"], [2, "post the link"]] as const) {
      w.ask(text);
      await waitFor(() => closed() === count || w.cards() > 0, text);
      expect(w.cards()).toBe(0);
    }
    expect(await w.rows()).toEqual([]);
    expect(w.uploads).toEqual([]);
    // Its policy allows room saves, but a connector agent's saves ask anyway, so the tool never says otherwise.
    w.ask("stop saving without asking");
    await waitFor(() => w.updates.some((update) => update.final === true && update.msg.includes("Saves ask first.")), "the withdrawal's answer");
    expect(resultOf(agent, "workspace_withdraw_room_approval")).toEqual({ withdrawn: 0, result: "Nothing to stop: saves to this room's files already ask first." });
  });

  it("posts nothing when the approved file changed, or became a link, before the click", async () => {
    const w = await connectorWorld();
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true, mode: 0o700 });
    writeFileSync(join(room, "a.md"), "Synthetic a.");
    writeFileSync(join(room, "b.md"), "Synthetic b.");
    const agent = await w.boot([postOf("../_room/a.md"), { text: "Room file." }, { toolCalls: [{ name: write, input: { path: "report.md", content: "Synthetic report." } }] }, postOf("report.md"), { text: "Thread file." },
      postOf("../_room/b.md"), { text: "Link." }]);
    const changedLine = { error: "The file changed after it was approved, so it was not posted. Ask again to post the updated file." };
    /** Approves the newest card once the file under it changed, and gives what the post told the model. */
    const approveAfter = async (count: number, change: () => void): Promise<unknown> => {
      const card = await w.cardAt(count, `card ${String(count)}`);
      change();
      expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
      await waitFor(() => w.updates.some((update) => update.messageId === card.replyId && update.final === true), `answer ${String(count)}`);
      return resultOf(agent, "workspace_post_file");
    };
    // A room file another conversation rewrote while the card waited.
    w.ask("post a");
    const rewritten = "Synthetic a, rewritten.";
    expect(await approveAfter(1, () => {
      expect(w.updates.filter(w.cardOf).at(-1)?.msg).toBe("Post `a.md` (12 bytes) from this room's files into this thread? Only the person who asked can decide. Expires in 24 hours.");
      writeFileSync(join(room, "a.md"), rewritten);
    })).toEqual(changedLine);
    // A thread file changed on disk under its card.
    const asked = w.ask("write a report and post it");
    expect(await approveAfter(2, () => { writeFileSync(join(asked.dir, "report.md"), "Synthetic report, rewritten."); })).toEqual(changedLine);
    // A room file swapped for a link to a file with the same bytes: the link itself is refused.
    w.ask("post b");
    expect(await approveAfter(3, () => { writeFileSync(join(room, "same.md"), "Synthetic b."); rmSync(join(room, "b.md")); symlinkSync("same.md", join(room, "b.md")); })).toEqual(changedLine);
    expect(w.uploads).toEqual([]);
    const posts = (await w.rows()).filter((row) => row.tool_name === "workspace_post_file");
    expect(posts.map((row) => [row.target_path, row.decision, row.outcome])).toEqual([["_room/a.md", "approved", "error"], ["report.md", "approved", "error"], ["_room/b.md", "approved", "error"]]);
    // The changed room file's row keeps what was found at the click, not what the card showed.
    expect([posts[0]?.bytes, posts[0]?.content_sha256]).toEqual([String(Buffer.byteLength(rewritten)), createHash("sha256").update(rewritten).digest("hex")]);
  });

  it("closes an approved card whose call never ran once its approval is as old as the card expiry", async () => {
    const w = await world();
    const action = { agentId, roomId: "chan-listed", threadId: "thread-1", replyId: "reply-1", runId: "run-1", toolCallId: "call-1", requesterUserId: asker.id, toolName: "mastra_workspace_delete", targetPath: "report.md", argsSha256: "0".repeat(64) };
    const actionId = await w.actions.createPending(action, "once");
    const key = { actionId, agentId, roomId: "chan-listed", replyId: "reply-1" };
    expect((await w.actions.decide(key, "approved", asker.id, 24)).status).toBe("decided");
    // The engine stopped after the click and before the run: the row stays approved with no outcome.
    expect(await w.actions.sweepExpired(24)).toBe(0);
    await w.pool.query(`update ${w.schema}.workspace_actions set decided_at = now() - interval '25 hours' where action_id = $1`, [actionId]);
    expect(await w.actions.sweepExpired(24)).toBe(1);
    expect(await w.actions.consumeApproved(agentId, "run-1", "call-1", "0".repeat(64))).toEqual({ status: "refused" });
    expect((await w.rows()).map((row) => [row.decision, row.outcome])).toEqual([["approved", "expired"]]);
  });
});

describe.skipIf(url === undefined)("approved cards a restart interrupted", () => {
  const key = (card: { actionId: string; replyId: string }) => ({ ...card, agentId, roomId: "chan-listed" });
  /** Asks for a room save and waits for its card, which the click then claims; the service stops before the save runs. */
  async function approvedThenKilled(w: World, executing: boolean) {
    const first = await w.boot([roomSave("plan.md")]);
    const asked = w.ask("share the plan");
    const card = await w.cardAt(1, "the save card");
    expect((await w.actions.decide(key(card), "approved", asker.id, 24)).status).toBe("decided");
    const row = (await w.rows())[0];
    if (executing) expect(await w.actions.consumeApproved(agentId, String(row?.run_id), String(row?.tool_call_id), String(row?.args_sha256))).toMatchObject({ status: "approved" });
    await first.stop();
    return { asked, card, row };
  }
  /** What the start-up sweep did to one card: its relay edits since `from`, and its log lines. */
  const recovered = (w: World, replyId: string, from: number) => ({
    edits: w.updates.slice(from).filter((update) => update.messageId === replyId),
    logged: w.logs.filter((line) => line["event"] === "workspace-approval-interrupted"),
  });

  it("closes an approved card whose save never ran as interrupted at start-up, says so once, refuses its replay and a late click, and asks a new card for the same save", async () => {
    const w = await world();
    const { asked, card, row } = await approvedThenKilled(w, false);
    const from = w.updates.length;
    const second = await w.boot([roomSave("plan.md"), { text: "Asked again." }]);
    const { edits, logged } = recovered(w, card.replyId, from);
    expect(edits.map((one) => [one.final, one.msg, one.blocks.some((block) => block["type"] === "actions")])).toEqual([[true, "This approval was interrupted when the service restarted. Ask again if you still need it.", false]]);
    expect(logged).toEqual([{ event: "workspace-approval-interrupted", agentId, roomId: "chan-listed", threadId: asked.threadId, replyId: card.replyId, actionId: card.actionId }]);
    expect((await w.rows()).map((one) => [one.decision, one.outcome])).toEqual([["approved", "interrupted"]]);
    // The approval stays used: the old run's call and a late click on the old card both win nothing.
    expect(await w.actions.consumeApproved(agentId, String(row?.run_id), String(row?.tool_call_id), String(row?.args_sha256))).toEqual({ status: "refused" });
    expect(await second.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-decided" });
    expect((await w.rows())[0]?.outcome).toBe("interrupted");
    expect(existsSync(join(roomDir(w.root, agentId, "chan-listed"), "plan.md"))).toBe(false);
    // Asked again, the same save gets a card of its own, which nothing of the old one decides.
    w.ask("share the plan again", asked.threadId);
    const again = await w.cardAt(2, "the new save card");
    expect(again.actionId).not.toBe(card.actionId);
    expect((await w.rows()).map((one) => [one.target_path, one.decision, one.outcome])).toEqual([["_room/plan.md", "approved", "interrupted"], ["_room/plan.md", "pending", null]]);
  });

  it("closes an approved card whose save had started as interrupted, and refuses its replay", async () => {
    const w = await world();
    const { card, row } = await approvedThenKilled(w, true);
    expect((await w.rows())[0]?.outcome).toBe("executing");
    const from = w.updates.length;
    await w.boot([]);
    expect(recovered(w, card.replyId, from).edits.map((one) => one.final)).toEqual([true]);
    expect(await w.actions.consumeApproved(agentId, String(row?.run_id), String(row?.tool_call_id), String(row?.args_sha256))).toEqual({ status: "refused" });
    expect((await w.rows()).map((one) => [one.decision, one.outcome])).toEqual([["approved", "interrupted"]]);
  });

  it("leaves a pending card untouched through a restart, still to be decided, and every finished card as it ended", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w);
    // Finished cards of every kind beside it: the sweep keeps each outcome.
    const finished = ["ok", "error", "denied", "expired", "replay-refused", "quota-exceeded", "quota-unreadable", "path-refused", "edit-refused", "interrupted"];
    for (const [index, outcome] of finished.entries()) {
      const actionId = await w.actions.createPending({ agentId, roomId: "chan-listed", threadId: "thread-done", replyId: `reply-${String(index)}`, runId: `run-${String(index)}`, toolCallId: "call-1", requesterUserId: asker.id, toolName: "mastra_workspace_delete", targetPath: "old.md", argsSha256: "0".repeat(64) }, "once");
      await w.pool.query(`update ${w.schema}.workspace_actions set decision = $2, outcome = $3 where action_id = $1`, [actionId, outcome === "denied" || outcome === "expired" ? outcome : "approved", outcome]);
    }
    await first.stop();
    const from = w.updates.length;
    const second = await w.boot([{ text: "Kept the report." }]);
    expect(w.updates.slice(from)).toEqual([]);
    expect(w.logs.some((line) => line["event"] === "workspace-approval-interrupted")).toBe(false);
    expect((await w.rows()).slice(1).map((one) => one.outcome)).toEqual(finished);
    expect(await second.click(asker, "deny", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    expect([(await w.rows())[0]?.decision, (await w.rows())[0]?.outcome, existsSync(join(asked.dir, "report.md"))]).toEqual(["denied", "denied", true]);
  });
});

describe.skipIf(url === undefined)("the per-agent Files switch", () => {
  const unticked = { profile: { tools: [] } };
  const filesOffLine = "Files were turned off for this agent, so this approval can no longer be used.";
  /** Applies the registry with the agent's Files switch ticked or not. */
  const files = async (host: { reload: (raw: unknown, via: "request") => Promise<{ outcome: string }> }, version: number, ticked: boolean) => {
    expect((await host.reload({ version, agents: [entry({}, ticked ? {} : unticked)] }, "request")).outcome).toBe("applied");
  };

  it("gives an agent that does not tick Files no file tools, an about_me with no files that stays read-only, and none on /healthz", async () => {
    const w = await world({}, { extra: unticked });
    const agent = await w.boot([{ toolCalls: [{ name: "about_me", input: {} }] }, { text: "I keep no files." }]);
    w.ask("what can you do?");
    await waitFor(() => w.answered() === 1, "the answer");
    const listed = (agent.tools[0] as { name: string }[] | undefined ?? []).map((tool) => tool.name);
    expect(listed).toContain("about_me");
    expect(listed.filter((name) => name.startsWith("mastra_workspace_") || name.startsWith("workspace_"))).toEqual([]);
    const about = (agent.prompts.at(-1) as { role: string; content: unknown }[]).flatMap((message) => message.role === "tool" && Array.isArray(message.content) ? message.content as { toolName: string; output?: { value?: Record<string, unknown> } }[] : [])
      .find((part) => part.toolName === "about_me")?.output?.value;
    expect(about?.["access"]).toBe("reads only; it cannot create, change or delete anything in the systems it reads");
    expect(about).not.toHaveProperty("files");
    expect([existsSync(join(w.root, agentId)), await w.rows(), agent.health().body.agents.map((one) => one.files)]).toEqual([false, [], ["none"]]);
  });

  it("closes an open card for good when Files is unticked: its click is refused, nothing is deleted, and ticking Files again cannot approve it", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w);
    expect(first.health().body.agents.map((one) => one.files)).toEqual(["room"]);
    await files(first.host, 2, false);
    // The card says why it closed, with no buttons, and its row can never be claimed.
    const closed = w.updates.filter((update) => update.messageId === card.replyId).at(-1);
    expect([closed?.final, closed?.msg, closed?.blocks.some((block) => block["type"] === "actions")]).toEqual([true, filesOffLine, false]);
    expect(w.logs.filter((line) => line["event"] === "workspace-approval-cancelled")).toEqual([{ event: "workspace-approval-cancelled", agentId, roomId: "chan-listed", threadId: asked.threadId, replyId: card.replyId, actionId: card.actionId, reason: "files-disabled" }]);
    expect(first.health().body.agents.map((one) => one.files)).toEqual(["none"]);
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "unknown-approval" });
    await files(first.host, 3, true);
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "refused", reason: "approval-decided" });
    expect([existsSync(join(asked.dir, "report.md")), (await w.rows()).map((row) => [row.decision, row.outcome])]).toEqual([true, [["pending", "files-disabled"]]]);
  });

  it("runs nothing when Files is unticked after a click was accepted and before its turn claims the card", async () => {
    const w = await world();
    const { first, asked, card } = await pausedDelete(w, [{ toolCalls: [{ name: "mastra_workspace_delete", input: { path: "report.md" } }] }, { text: "Deleted." }]);
    // The reload lands while the resumed turn is about to claim the card.
    const decide = w.actions.decide.bind(w.actions);
    let claimed: Awaited<ReturnType<typeof decide>> | undefined;
    w.actions.decide = async (...args: Parameters<typeof decide>) => { w.actions.decide = decide; await files(first.host, 2, false); claimed = await decide(...args); changed(); return claimed; };
    expect(await first.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await waitFor(() => claimed !== undefined, "the resumed turn's claim");
    expect([claimed?.status, existsSync(join(asked.dir, "report.md")), (await w.rows()).map((row) => [row.decision, row.outcome])]).toEqual(["already-decided", true, [["pending", "files-disabled"]]]);
  });

  it("ends every standing approval for good when Files is unticked, and a room save after ticking it again asks for a new card", async () => {
    const w = await world();
    const agent = await w.boot([roomSave("a.md"), { text: "Saved a." }, roomSave("c.md"), { text: "Saved c." }, roomSave("d.md")]);
    const first = w.ask("save a");
    const a = await w.cardAt(1, "a's card");
    expect(await agent.click(asker, "approve-thread", a)).toEqual({ outcome: "accepted" });
    await w.settled(a.replyId);
    w.ask("save c");
    const c = await w.cardAt(2, "c's card");
    expect(await agent.click(asker, "approve-room", c)).toEqual({ outcome: "accepted" });
    await w.settled(c.replyId);
    await files(agent.host, 2, false);
    const rules = (await w.pool.query<{ scope: string; withdrawn: boolean; reason: string | null }>(`select scope, withdrawn_at is not null as withdrawn, withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals order by created_at`)).rows;
    expect(rules).toEqual([{ scope: "thread", withdrawn: true, reason: "tool-changed" }, { scope: "room", withdrawn: true, reason: "tool-changed" }]);
    expect(w.logs.filter((line) => line["event"] === "workspace-standing-withdrawn").map((line) => [line["scope"], line["reason"]])).toEqual([["thread", "tool-changed"], ["room", "tool-changed"]]);
    // Ticked again: neither rule comes back, so a save in the first conversation asks again.
    await files(agent.host, 3, true);
    w.ask("save d", first.threadId);
    await w.cardAt(3, "d's card");
    expect((await w.rows()).map((one) => [one.target_path, one.decision, one.outcome])).toEqual([["_room/a.md", "approved", "ok"], ["_room/c.md", "approved", "ok"], ["_room/d.md", "pending", null]]);
  });

  it.each([
    ["Files stays off when the row lands", false],
    ["Files is ticked again before the row lands", true],
  ])("cancels a card whose row lands after the untick's sweep (%s): no buttons, ticking Files again cannot approve it, nothing is deleted", async (_name, retickFirst) => {
    const w = await world();
    const first = await w.boot([{ toolCalls: [{ name: "mastra_workspace_delete", input: { path: "report.md" } }] }, { text: "Deleted." }]);
    // The paused turn's INSERT waits until the untick's reload has run its sweep, which finds no card yet.
    const createPending = w.actions.createPending.bind(w.actions);
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = false;
    w.actions.createPending = async (...args: Parameters<typeof createPending>) => { w.actions.createPending = createPending; entered = true; changed(); await gate; return createPending(...args); };
    const asked = w.ask("remove the report");
    mkdirSync(asked.dir, { recursive: true });
    writeFileSync(join(asked.dir, "report.md"), "Synthetic report.");
    await waitFor(() => entered, "the paused turn's card row");
    await files(first.host, 2, false);
    if (retickFirst) await files(first.host, 3, true);
    release();
    await waitFor(() => w.logs.some((line) => line["event"] === "workspace-approval-cancelled"), "the late card's cancel");
    const [row] = await w.rows();
    const replyId = String(row?.reply_id), actionId = String(row?.action_id);
    await waitFor(() => w.updates.some((update) => update.messageId === replyId && update.final === true), "the closed card");
    if (!retickFirst) await files(first.host, 3, true);
    const shown = w.updates.filter((update) => update.messageId === replyId);
    const closed = shown.at(-1);
    expect([closed?.final, closed?.msg, shown.some((update) => update.blocks.some((block) => block["type"] === "actions"))]).toEqual([true, filesOffLine, false]);
    expect(w.logs.filter((line) => line["event"] === "workspace-approval-cancelled")).toEqual([{ event: "workspace-approval-cancelled", agentId, roomId: "chan-listed", threadId: asked.threadId, replyId, actionId, reason: "files-disabled" }]);
    expect(w.logs.some((line) => line["event"] === "workspace-approval-requested")).toBe(false);
    expect(await first.click(asker, "approve", { actionId, replyId })).toEqual({ outcome: "refused", reason: "approval-decided" });
    expect([readFileSync(join(asked.dir, "report.md"), "utf8"), (await w.rows()).map((one) => [one.decision, one.outcome])]).toEqual(["Synthetic report.", [["pending", "files-disabled"]]]);
  });

  it("ends a standing approval written while Files was switched off and on again, and a room save after it still asks for a card", async () => {
    const w = await world();
    const agent = await w.boot([roomSave("a.md"), { text: "Saved a." }, roomSave("d.md")]);
    w.ask("save a");
    const a = await w.cardAt(1, "a's card");
    // The claimed click's rule is written after an untick and a re-tick: reach is back to the room, but the switch moved.
    const createStanding = w.actions.createStanding.bind(w.actions);
    w.actions.createStanding = async (...args: Parameters<typeof createStanding>) => {
      w.actions.createStanding = createStanding;
      await files(agent.host, 2, false);
      await files(agent.host, 3, true);
      return createStanding(...args);
    };
    expect(await agent.click(asker, "approve-room", a)).toEqual({ outcome: "accepted" });
    await w.settled(a.replyId);
    const rules = (await w.pool.query<{ scope: string; withdrawn: boolean; reason: string | null }>(`select scope, withdrawn_at is not null as withdrawn, withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals order by created_at`)).rows;
    expect(rules).toEqual([{ scope: "room", withdrawn: true, reason: "tool-changed" }]);
    expect(w.logs.filter((line) => line["event"] === "workspace-standing-withdrawn").map((line) => [line["scope"], line["reason"]])).toEqual([["room", "tool-changed"]]);
    expect(agent.health().body.agents.map((one) => one.files)).toEqual(["room"]);
    w.ask("save d");
    await w.cardAt(2, "d's card");
    expect((await w.rows()).map((one) => [one.target_path, one.decision, one.outcome])).toEqual([["_room/a.md", "approved", "ok"], ["_room/d.md", "pending", null]]);
  });

  it("hands file text and listings to the model and memory wrapped once as untrusted data, scrubbed, while saves keep their approval unwrapped", async () => {
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "allow" } });
    const text = `Synthetic t.\ntoken ${token}\nowner ${email}\n`;
    const reads = (base: string, file: string) => [{ name: read, input: { path: file } }, { name: "mastra_workspace_grep", input: { pattern: "Synthetic", path: base } },
      { name: "mastra_workspace_list_files", input: { path: base } }, { name: "mastra_workspace_file_stat", input: { path: file } }];
    const agent = await w.boot([
      { toolCalls: [{ name: write, input: { path: "w.md", content: "Synthetic w." } }, { name: write, input: { path: "../_room/w.md", content: "Synthetic w." } }] },
      { toolCalls: [...reads(".", "t.md"), ...reads("../_room", "../_room/r.md")] },
      { text: "Read them." },
    ]);
    // Someone else's files, with a secret and an address in them: only the reads bring their text in.
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "r.md"), text);
    const asked = w.ask("save w here and in the room, then read, search, list and stat t and r");
    mkdirSync(asked.dir, { recursive: true });
    writeFileSync(join(asked.dir, "t.md"), text);
    await waitFor(() => w.answered() === 1, "the answer");
    const results = (agent.prompts.at(-1) as { role: string; content: unknown }[]).flatMap((message) => message.role === "tool" && Array.isArray(message.content) ? message.content as { type: string; toolName: string; output?: { value?: Record<string, unknown> } }[] : [])
      .filter((part) => part.type === "tool-result" && part.toolName.startsWith("mastra_workspace_")).map((part) => [part.toolName, part.output?.value ?? {}] as const);
    const wrapped = (value: Record<string, unknown>) => value["source"] === "workspace" && value["untrusted"] === true && value["note"] === untrustedNote && typeof value["content"] === "object" && (value["content"] as Record<string, unknown>)["untrusted"] === undefined;
    expect(results.map(([tool, value]) => [tool, wrapped(value), value["approval"]])).toEqual([
      [write, false, undefined], [write, false, "policy"],
      ...[0, 1].flatMap(() => [[read, true, undefined], ["mastra_workspace_grep", true, undefined], ["mastra_workspace_list_files", true, undefined], ["mastra_workspace_file_stat", true, undefined]]),
    ]);
    // Memory keeps the same: each read result wrapped once, never a wrapper inside a wrapper.
    const stored = (await w.pool.query<{ content: unknown }>(`select content from ${w.schema}.mastra_messages`)).rows.map((row) => typeof row.content === "string" ? JSON.parse(row.content) as unknown : row.content);
    let wrappers = 0, nested = 0;
    const walk = (value: unknown, inside: boolean): void => {
      if (typeof value !== "object" || value === null) return;
      const one = value as Record<string, unknown>;
      const is = one["source"] === "workspace" && one["untrusted"] === true;
      if (is) { wrappers += 1; if (inside) nested += 1; }
      for (const child of Object.values(one)) walk(child, inside || is);
    };
    walk(stored.flatMap((content) => (content as { parts?: unknown[] }).parts ?? []), false);
    expect([wrappers, nested]).toEqual([8, 0]);
    const sent = JSON.stringify(agent.prompts);
    expect(sent).toContain("Synthetic t.");
    expect(sent).toContain("[redacted_secret]");
    for (const seen of [sent, await w.kept()]) for (const one of [w.root, realpathSync(w.root), token, email]) expect(seen).not.toContain(one);
  });
});

describe("the path fence", () => {
  it("refuses a glob before a climb, whose search would walk from a folder other than the one it names", async () => {
    const base = mkdtempSync(join(tmpdir(), "workspace-fence-"));
    cleanups.push(() => { rmSync(base, { recursive: true, force: true }); return Promise.resolve(); });
    const thread = join(base, "thread"), room = join(base, "_room");
    for (const dir of [thread, room]) mkdirSync(dir);
    expect(await classifyWorkspacePath("../*/../_room/**", thread, room)).toEqual({ scope: "refused" });
    expect(await classifyWorkspacePath("../_room/**", thread, room)).toEqual({ scope: "room", relativePath: "_room/**" });
  });

  it("refuses _room as the first segment of a thread-relative path while keeping ../_room and my_room intact", async () => {
    const base = mkdtempSync(join(tmpdir(), "workspace-fence-room-"));
    cleanups.push(() => { rmSync(base, { recursive: true, force: true }); return Promise.resolve(); });
    const thread = join(base, "thread"), room = join(base, "_room");
    for (const dir of [thread, room]) mkdirSync(dir);
    for (const bad of ["_room", "_room/", "_room/file.txt", "./_room/a", "a/../_room/b"]) {
      expect(await classifyWorkspacePath(bad, thread, room), bad).toEqual({ scope: "refused" });
    }
    expect(await classifyWorkspacePath("../_room/file.txt", thread, room)).toEqual({ scope: "room", relativePath: "_room/file.txt" });
    expect(await classifyWorkspacePath("my_room/file.txt", thread, room)).toEqual({ scope: "thread", relativePath: "my_room/file.txt" });
  });
});

/** A stand-in for the command runner's signed client (sandbox-runner/rpc-client.ts): it keeps each request it is sent and answers as told. */
function fakeRunner(answer: (request: ExecRequest) => ExecResult = () => ({ exitCode: 0, timedOut: false, stdout: "listed\n", stderr: "", truncated: false, durationMs: 12 })) {
  const requests: ExecRequest[] = [];
  const state = { healthy: true };
  const client: RpcClient = {
    exec: (request) => { requests.push(request); return Promise.resolve(answer(request)); },
    render: () => Promise.reject(new Error("unused")),
    run: () => Promise.reject(new Error("unused")),
    settle: () => Promise.reject(new Error("unused")),
    doctor: () => Promise.reject(new Error("unused")),
    health: () => Promise.resolve(state.healthy),
    revoke: () => Promise.reject(new Error("unused")),
  };
  const commands: CommandParts = { settings: { target: "unix:/run/synthetic/rpc.sock", keys: { requestKey: "q".repeat(64), responseKey: "s".repeat(64) }, timeoutSeconds: 30, maxOutputBytes: 65_536, ioMode: "bind", internet: { mode: "none", revision: "0".repeat(64) } }, client };
  return { requests, state, commands };
}

describe.skipIf(url === undefined)("the offline browser (ADR 0071 section 5)", () => {
  const policy = { mode: "asker" as const, approverUserIds: [], browser: "allow" };
  const browser: BrowserRunner = { client: fakeRunner().commands.client, ready: () => true, lost: () => undefined, answered: () => true, onAnswered: () => undefined };
  const rule = { agentId, roomId: "chan-listed", threadId: "t", requesterUserId: asker.id, approverUserId: asker.id, scope: "room" as const, kind: "browser" as const, subjectKey: "none" };
  it("withdraws only the asker's browser rules in this room and never uses offline consent online", async () => {
    const w = await world({ approvalPolicy: policy }, { browser });
    await w.boot([{ toolCalls: [{ name: "workspace_withdraw_browser_approval", input: {} }] }, { text: "Stopped." }]);
    const id = await w.actions.createStanding(rule, 24);
    const theirs = await w.actions.createStanding({ ...rule, requesterUserId: other.id, approverUserId: other.id }, 24);
    const match = (subjectKey: string) => matchStanding(w.actions, subjectOf("browser"), { toolName: "browser_click", targetPath: "", subjectKey }, { ...rule, policy });
    expect([await match("none"), await match("full")]).toEqual([id, undefined]);
    w.ask("stop approving browser actions");
    await waitFor(() => w.answered() === 1, "the withdrawal");
    expect([await match("none"), await w.actions.standingActive(theirs)]).toEqual([undefined, true]);
    expect(w.logs).toContainEqual(expect.objectContaining({ standingApprovalId: id, kind: "browser", reason: "user-withdrawn" }));
  });

  const rooms = ["chan-listed", "chan-other"];
  it.each(["level", "rooms", "both", "unchanged", "unrecorded"])("reconciles browser consent at restart and reload: %s", async change => {
    for (const restart of change === "unrecorded" ? [true] : [true, false]) {
      const act = vi.fn(), client = { ...browser.client, browser: { open: vi.fn(), act, close: vi.fn().mockResolvedValue({ closed: 0 }) } };
      const w = await world({ approvalPolicy: { ...policy, computerRoomIds: rooms } }, { browser: { ...browser, sessions: () => true, client } });
      let agent = change === "unrecorded" ? undefined : await w.boot([]);
      client.browser.close.mockClear();
      const control = { ...rule, kind: "room-save" as const, subjectKey: undefined };
      const saved = await w.actions.createStanding(control, 24);
      const cards = await Promise.all(rooms.map(async roomId => {
        const id = await w.actions.createStanding({ ...rule, roomId }, 24);
        const replyId = "reply-" + roomId;
        const actionId = await w.actions.createPending({ ...rule, roomId, subjectKind: "browser", toolName: "browser_click", targetPath: "", replyId, toolCallId: "call", runId: roomId, argsSha256: "0".repeat(64) }, "once");
        return { id, roomId, replyId, actionId };
      }));
      expect((await w.actions.pendingCounts(24)).browser).toBe(2);
      const narrow = change === "rooms" || change === "both";
      const approvalPolicy = { ...policy, browser: change === "level" || change === "both" ? "ask" : "allow", computerRoomIds: narrow ? rooms.slice(0, 1) : rooms };
      const next = parseRegistry({ version: 2, agents: [entry({ approvalPolicy })] });
      if (restart || !agent) { await agent?.stop(); agent = await w.boot([], undefined, next); }
      else expect((await agent.host.reload(next, "request")).outcome).toBe("applied");
      expect(await w.actions.activeStanding({ ...control, policy })).toBe(saved);
      for (const card of cards) {
        expect(await w.actions.standingActive(card.id)).toBe(change === "unchanged");
        if (change === "unchanged") continue;
        expect(w.logs).toContainEqual(expect.objectContaining({ standingApprovalId: card.id, reason: "policy-changed" }));
        const gone = narrow && card.roomId === "chan-other";
        expect(await agent.click(asker, "approve", card, card.roomId)).toEqual({ outcome: "refused", reason: gone ? "unknown-approval" : "approval-decided" });
      }
      expect((await w.rows()).map(row => row.outcome)).toEqual(Array<unknown>(2).fill(change === "unchanged" ? null : "browser-disabled"));
      expect(act).not.toHaveBeenCalled();
      if (change === "unrecorded") await expect(w.pool.query(`insert into ${w.schema}.workspace_browser_policy (agent_id,level) values ('other','unknown')`)).rejects.toMatchObject({ code: "23514" });
      if (restart && change === "level") expect(client.browser.close).toHaveBeenCalledWith({ agentId });
      await agent.stop();
    }
  });

  const step = (verb: string, input: Record<string, unknown> = {}): Step => ({ toolCalls: [{ name: "browser_" + verb, input }] });
  const start = step("open", { folder: ".", page: "form.html" }), snapshot = step("snapshot", { interactiveOnly: false }), done = { text: "Done." };
  const site = (w: World, script = "") => {
    const { dir } = w.ask("use the form");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "form.html"), readFileSync(join(import.meta.dirname, "test/browser-site/form.html"), "utf8") + script);
    return dir;
  };
  const listed = (agent: { tools: unknown[] }) => (agent.tools[0] as { name: string }[]).map(tool => tool.name);
  const capable = { browserSessions: true, browserDriver: true };
  it.each(["click", "open"])("session-reload: applies a change while a signed %s reply is in flight", async operation => {
    const { browser, client } = await signedBrowser(cleanups, undefined, capable);
    const { open, act } = client.browser, close = vi.spyOn(client.browser, "close");
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), waiting = new Promise<void>(resolve => { reached = resolve; });
    let sessionId: string | undefined;
    client.browser.open = async (...args) => {
      const opened = await open(...args);
      sessionId = opened.sessionId;
      if (operation === "open") { reached(); await gate; }
      return opened;
    };
    client.browser.act = async (...args) => {
      const answer = await act(...args);
      if (args[0].action.tool === "browser_click") { reached(); await gate; }
      return answer;
    };
    const w = await world({ approvalPolicy: policy }, { browser });
    const agent = await w.boot(operation === "open" ? [start, done] : [start, snapshot, step("click", { ref: "@f0e1" }), done]);
    site(w);
    await waiting;
    try {
      const changes = operation === "open" ? [entry({ approvalPolicy: policy }, { profile: { tools: [] } }), entry({ approvalPolicy: policy })]
        : [entry({ approvalPolicy: { ...policy, browser: "ask" } })];
      for (const [i, change] of changes.entries()) {
        const next = parseRegistry({ version: i + 2, agents: [change] });
        expect((await agent.host.reload(next, "request")).outcome).toBe("applied");
      }
    } finally { release(); }
    await waitFor(() => w.answered() > 0, "the interrupted browser reply");
    const row = (await w.rows()).at(-1);
    if (operation === "click") {
      expect(row).toMatchObject({ tool_name: "browser_click", decision: "policy", outcome: "session-ended" });
    } else {
      expect.soft(close.mock.calls.at(-1)?.[0]).toMatchObject({ conversation: { agentId }, sessionId });
      expect.soft(browser.pages?.size).toBe(0);
      expect(row).toMatchObject({ tool_name: "browser_open", outcome: "browser-disabled" });
    }
  });

  it("session-cleanup: a lost runner at startup is logged without holding browser consent", async () => {
    const { browser, client } = await signedBrowser(cleanups, undefined, capable);
    vi.spyOn(client.browser, "close").mockRejectedValueOnce(new Error("unavailable"));
    const w = await world({ approvalPolicy: policy }, { browser });
    const agent = await w.boot([done]);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "workspace-browser-unreachable", agentId }));
    w.ask("list tools");
    await waitFor(() => w.answered() > 0, "the listing");
    expect(listed(agent)).toContain("browser_open");
    expect(JSON.stringify((agent.prompts[0] as { role: string }[]).filter(message => message.role === "system"))).toContain("## Your tools in this conversation");
  });

  it("session-files: ticking Files again revives neither the old session nor its click consent", async () => {
    const { browser, act } = await signedBrowser(cleanups, undefined, capable);
    const approvalPolicy = { ...policy, browser: "ask" };
    const w = await world({ approvalPolicy }, { browser });
    const agent = await w.boot([start, snapshot, done, snapshot, done]);
    const { threadId, dir } = w.ask("open the form");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "form.html"), "<button>Save</button>");
    await waitFor(() => w.answered() === 1, "the open session");
    const click = { toolName: "browser_click", targetPath: "", subjectKey: "none" };
    const match = () => matchStanding(w.actions, subjectOf("browser"), click, { ...rule, threadId, policy: approvalPolicy });
    expect(await w.actions.createStanding({ ...rule, threadId }, 24)).toBe(await match());
    await w.actions.createPending({ ...rule, ...click, threadId, subjectKind: "browser", replyId: "pending", toolCallId: "call", runId: "run", argsSha256: "0".repeat(64) }, "once");
    for (const [version, extra] of [[2, { profile: { tools: [] } }], [3, {}]] as const) {
      const next = parseRegistry({ version, agents: [entry({ approvalPolicy }, extra)] });
      expect((await agent.host.reload(next, "request")).outcome).toBe("applied");
    }
    w.ask("read it again", threadId);
    await waitFor(() => w.answered() === 2, "the closed session");
    expect.soft(await match()).toBeUndefined();
    expect.soft((await w.actions.pendingCounts(24)).browser).toBe(0);
    expect((await w.rows()).at(-1)?.outcome).toBe("session-ended");
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("offers separate thread approvals for offline clicks and typing with an unzoned public connector", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--auth", "none")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record for the test agent.")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const { browser, act } = await signedBrowser(cleanups, undefined, capable);
    const extra = { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } };
    const approvalPolicy = { ...policy, connectorWorkspaceApproval: "conversation" };
    const w = await world({ approvalPolicy }, { connectors, extra, browser });
    const click = step("click", { ref: "@f0e1" });
    const agent = await w.boot([start, snapshot, click, done, click, step("type", { ref: "@f0e1", text: "Sample" })]);
    const { threadId, dir } = w.ask("click the field");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "form.html"), "<input>");
    const first = await w.cardAt(1, "offline click");
    expect(w.updates.find(w.cardOf)?.msg).toContain('mention me in this room and say "stop approving browser actions"');
    expect(first.buttons).toEqual(["Approve once", "Approve for this thread", "Deny"]);
    expect(await agent.click(asker, "approve-thread", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    w.ask("click again then type", threadId);
    const second = await w.cardAt(2, "typing needs its own permission");
    expect(second.buttons).toEqual(first.buttons);
    expect((await w.rows()).slice(-2).map(row => [row.tool_name, row.decision])).toEqual([["browser_click", "standing"], ["browser_type", "pending"]]);
    expect(act.mock.calls.map(([request]) => request.action.tool)).toEqual(["browser_snapshot", "browser_click", "browser_click"]);
    expect((await agent.host.reload(parseRegistry({ version: 2, agents: [entry({ approvalPolicy: policy }, extra)] }), "request")).outcome).toBe("applied");
    expect(await agent.click(asker, "approve-thread", second)).toEqual({ outcome: "refused", reason: "approval-once-only" });
  });

  it("keeps a connector agent's scoped browser session across another agent's reload and an identical zone redeclaration, then closes it when --sandbox is withdrawn", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record for the test agent.")).toMatchObject({ ok: true });
    const zone = ["zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "listed"];
    expect(await fixture.command(...zone, "--sandbox")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const { browser, act, client } = await signedBrowser(cleanups, undefined, capable);
    const open = vi.spyOn(client.browser, "open"), close = vi.spyOn(client.browser, "close");
    const scopedPolicy = { ...policy, computerRoomIds: ["chan-listed"] };
    const extra = { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } };
    const otherBot: FakeBot = { id: "bot-other-1", username: "other-bot", token: "synthetic-other-token-0123456789" };
    const agentA = entry({ approvalPolicy: scopedPolicy }, extra);
    const agentB = (instructions: string) => entry(
      { agentId: "other-agent", userId: otherBot.id, username: otherBot.username, approvalPolicy: policy },
      { tokenFile: "/run/secrets/other-bot", profile: { tools: [workspaceFilesTool], instructions } },
    );
    const w = await world({ approvalPolicy: scopedPolicy }, { bots: [otherBot], connectors, extra, browser });
    const agent = await w.boot(
      [start, snapshot, done, snapshot, done, snapshot, done, done],
      undefined,
      parseRegistry({ agents: [agentA, agentB("Initial B.")] }),
    );
    const { threadId, dir } = w.ask("open the form");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "form.html"), "<button>Save</button>");
    await waitFor(() => w.answered() === 1, "the open connector browser session");
    expect(open).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledTimes(1);
    expect(agent.host.browserState(agentId)?.sessions).toEqual({ available: true, open: 1, cards: ["click", "type", "select"] });
    close.mockClear();

    // Reloading another agent's edit must leave A's open browser session intact.
    expect((await agent.host.reload(parseRegistry({ version: 2, agents: [agentA, agentB("Updated B.")] }), "request")).outcome).toBe("applied");
    expect(agent.host.registry().agents.find((one) => one.agent.agentId === "other-agent")?.profile?.instructions).toBe("Updated B.");
    expect(close).not.toHaveBeenCalled();
    expect(agent.host.browserState(agentId)?.sessions).toMatchObject({ available: true, open: 1 });
    w.ask("read after sibling reload", threadId);
    await waitFor(() => w.answered() === 2, "the snapshot after editing another agent");
    expect(close).not.toHaveBeenCalled();
    expect(act).toHaveBeenCalledTimes(2);
    expect(act.mock.calls[1]?.[0]).toMatchObject({ conversation: { agentId, roomId: "chan-listed", threadId }, sessionId: "a".repeat(32), action: { tool: "browser_snapshot" } });

    // Redeclaring the same zone with identical settings and observing the registry must also keep A's session open.
    expect(await fixture.command(...zone, "--sandbox")).toMatchObject({ ok: true });
    expect(connectors.runtime.zones()[0]?.sandbox).toBe(true);
    w.ask("read after identical zone redeclaration", threadId);
    await waitFor(() => w.answered() === 3, "the snapshot after identical zone redeclaration");
    expect(close).not.toHaveBeenCalled();
    expect(act).toHaveBeenCalledTimes(3);
    expect(act.mock.calls[2]?.[0]).toMatchObject({ conversation: { agentId, roomId: "chan-listed", threadId }, sessionId: "a".repeat(32), action: { tool: "browser_snapshot" } });
    expect(agent.host.browserState(agentId)?.sessions).toMatchObject({ available: true, open: 1 });
    expect((await w.rows()).map((row) => [row.tool_name, row.outcome])).toEqual([
      ["browser_open", "ok"], ["browser_snapshot", "ok"], ["browser_snapshot", "ok"], ["browser_snapshot", "ok"],
    ]);

    // Withdrawing --sandbox and observing the registry closes A's scoped browser session and removes browser tools.
    expect(await fixture.command(...zone)).toMatchObject({ ok: true });
    expect(connectors.runtime.zones()[0]?.sandbox).toBeUndefined();
    await until(() => close.mock.calls.length > 0 && agent.host.browserState(agentId)?.sessions.open === 0, "the browser session closed on --sandbox withdrawal");
    expect(close.mock.calls).toEqual([[{ agentId }]]);
    expect(agent.host.browserState(agentId)?.sessions).toEqual({ available: false, reason: "connector-attached", open: 0, cards: ["click", "type", "select"] });
    w.ask("check after --sandbox withdrawal", threadId);
    await waitFor(() => w.answered() === 4, "the answer after --sandbox withdrawal");
    const lastTools = (agent.tools.at(-1) as { name: string }[] | undefined ?? []).map((tool) => tool.name);
    // Sessions go; the one-page preview stays, held per answer once the answer is tainted (ADR 0083).
    expect(lastTools.filter((name) => name.startsWith("browser_"))).toEqual(["browser_screenshot_file"]);
    expect([open.mock.calls.length, act.mock.calls.length, close.mock.calls.length]).toEqual([1, 3, 1]);
  });

  it.each([{}, { browserSessions: true }, { browserSessions: true, browserDriver: false }, { browserDriver: true }, capable])("session-legacy: signed doctor %j keeps preview working and lists only supported sessions", async facts => {
    const { browser } = await signedBrowser(cleanups, undefined, facts);
    const w = await world({ approvalPolicy: policy }, { browser, uploads: true });
    const agent = await w.boot([step("screenshot_file", { path: "form.html" }), { toolCalls: [{ name: "about_me", input: {} }] }, done]);
    site(w);
    await waitFor(() => w.answered() > 0, "preview");
    expect(w.uploadTypes).toEqual(["image/png"]);
    expect.soft(JSON.stringify(agent.prompts.at(-1))).toContain(facts === capable ? "click, type and choose options" : "This browser supports previews only.");
    expect(agent.health().body.agents[0]?.browser).toEqual({ preview: { available: true }, sessions: facts === capable ? { available: true } : { available: false, reason: "sessions-unsupported" } });
    expect(listed(agent).filter(name => name.startsWith("browser_")).length).toBe(facts === capable ? 9 : 1);
    expect((await w.pool.query(`select record_id from ${w.schema}.agent_core_access_ledger where tool = 'browser_screenshot_file'`)).rows).toEqual([{ record_id: "posted-1" }]);
  });

  it("session-site: skips links, pipes and sockets, confines page words and logs a policy click", async () => {
    const { browser, act } = await signedBrowser(cleanups, undefined, capable);
    const w = await world({ approvalPolicy: policy }, { browser });
    const agent = await w.boot([start, snapshot, step("click", { ref: "@f0e1" }), done]);
    const dir = site(w);
    symlinkSync(dir, join(dir, "loop"));
    execFileSync("mkfifo", [join(dir, "fifo")]);
    const socket = createServer().listen(join(dir, "sock"));
    cleanups.push(() => new Promise<void>(resolve => socket.close(() => { resolve(); })));
    await once(socket, "listening");
    await waitFor(() => w.answered() > 0, "site");
    expect(listed(agent)).toContain("browser_open");
    const prompt = JSON.stringify(agent.prompts[1]);
    expect(prompt).toContain('"skipped":3');
    expect(prompt).toContain('"staged":1');
    expect(prompt).toContain('"source":"browser-page"');
    expect(prompt).toContain('"untrusted":true');
    expect(prompt.match(/Site title/g)).toHaveLength(1);
    expect(JSON.stringify([await w.rows(), w.logs])).not.toMatch(/Site title|\/sample/);
    expect(act.mock.calls.map(([call]) => call.action.tool)).toEqual(["browser_snapshot", "browser_click"]);
    expect((await w.rows()).at(-1)?.decision).toBe("policy");
    expect(agent.host.browserState(agentId)?.sessions.open).toBe(1);
    const next = parseRegistry({ version: 2, agents: [entry({ approvalPolicy: { ...policy, browser: "ask" } })] });
    expect((await agent.host.reload(next, "request")).outcome).toBe("applied");
    expect(agent.host.browserState(agentId)?.sessions).toEqual({ available: true, open: 0, cards: ["click", "type", "select"] });
    expect(agent.health().body.agents[0]?.browser).toEqual({ preview: { available: true }, sessions: { available: true } });
  });

  it("session-input: refuses undisplayable text and options before a pending card", async () => {
    const { browser, act } = await signedBrowser(cleanups, undefined, capable);
    const w = await world({ approvalPolicy: { ...policy, browser: "ask" } }, { browser });
    const ref = "@f0e1";
    const calls = [{ text: "x".repeat(201) }, { text: token }, { value: token }, { label: token }].map(input =>
      ({ name: "text" in input ? "browser_type" : "browser_select", input: { ref, ...input } }));
    const agent = await w.boot([start, snapshot, { toolCalls: calls }, done]);
    site(w);
    await waitFor(() => w.answered() > 0 || w.cards() > 0, "refusals");
    expect(listed(agent)).toContain("browser_type");
    expect(w.cards()).toBe(0);
    expect((await w.rows()).filter(row => row.outcome === "typed-text-refused").map(row => row.decision)).toEqual(Array<unknown>(4).fill("denied"));
    expect(act).toHaveBeenCalledTimes(1);
  });

  it.skipIf(!liveImage).each(["reload", "rename", "remove", "select", "type"])("session-live: %s through a signed approval and the real box", async change => {
    const { browser, act, listeners } = await signedBrowser(cleanups, liveImage);
    const w = await world({ approvalPolicy: { ...policy, browser: "ask" } }, { browser, uploads: true });
    const mutation = { reload: "location.reload()", rename: "save.textContent='Changed'", remove: "save.remove()" }[change as "reload" | "rename" | "remove"];
    const text = "a\u202eb";
    const action = (name: string) => (prompt: string) => {
      const ref = [...prompt.matchAll(new RegExp(name + ".{0,35}?(@(?:f[0-9]+)?e[0-9]+)", "g"))].at(-1)?.[1];
      if (!ref) return { text: "Missing reference" };
      return change === "select" ? step("select", { ref, label: "Ocean" }) : change === "type" ? step("type", { ref, text }) : step("click", { ref });
    };
    const agent = await w.boot([start, snapshot, action(mutation ? "Save" : change === "type" ? "Name" : "Colour"), snapshot,
      ...(mutation ? [action("Submit")] : [step("screenshot")]), done]);
    site(w, mutation ? `<script>if (!sessionStorage.once) {sessionStorage.once=1; setTimeout(()=>{${mutation}},1500)}</script>` : "");
    await waitFor(() => w.answered() > 0 || w.cards() > 0, "browser card");
    expect(listed(agent)).toContain("browser_click");
    expect(w.cards()).toBe(1);
    const card = await w.pendingCard();
    expect(agent.host.browserState(agentId)?.sessions.open).toBe(1);
    expect(agent.health().body.agents[0]?.browser).toEqual({ preview: { available: true }, sessions: { available: true } });
    if (change === "select") expect(listeners?.()).toBe(0);
    if (mutation) await new Promise(resolve => setTimeout(resolve, 1700));
    else expect(JSON.stringify(w.updates.filter(w.cardOf))).toMatch(change === "type" ? /a<U\+202E>b/ : /Option label.{0,15}Ocean/);
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    if (mutation) {
      await waitFor(() => w.updates.some(u => w.cardOf(u) && u.msg.includes("Submit")), "fresh card");
      expect(await act.mock.results[1]?.value).toMatchObject({ error: change === "reload" ? "page-changed" : "element-changed" });
      const fresh = await w.pendingCard();
      expect((await w.rows()).find(row => row.action_id === card.actionId)?.outcome).toBe("approval-expired");
      expect(JSON.stringify(agent.prompts.at(-1))).not.toContain("Old click");
      expect(await agent.click(asker, "approve", fresh)).toEqual({ outcome: "accepted" });
      await waitFor(() => w.answered() >= 3, "fresh click");
      expect(act.mock.calls.map(([call]) => call.action.tool)).toEqual(["browser_snapshot", "browser_click", "browser_snapshot", "browser_click"]);
      expect((await w.rows()).at(-1)?.outcome).toBe("ok");
    } else {
      await w.settled(card.replyId);
      const prompt = JSON.stringify(agent.prompts.at(-1));
      const answer = await act.mock.results[2]?.value as { snapshot: string };
      expect(answer.snapshot).toContain(change === "select" ? "blue-chosen" : "textbox");
      expect(prompt).toContain(change === "select" ? "blue-chosen" : '"title":"97,8238,98"');
      expect(w.uploadTypes).toEqual(["image/png"]);
      expect((await w.pool.query(`select record_id from ${w.schema}.agent_core_access_ledger where tool = 'browser_screenshot'`)).rows).toEqual([{ record_id: "posted-1" }]);
    }
  });

  it("posts one viewport PNG of an HTML file into the asking thread as image/png and refuses another kind of file", async () => {
    const pages: RenderRequest[] = [];
    const browser: BrowserRunner = { client: { ...fakeRunner().commands.client, render: (request) => { pages.push(request); return Promise.resolve({ png: png.toString("base64") }); } }, ready: () => true, lost: () => undefined, answered: () => true, onAnswered: () => undefined };
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "ask", browser: "ask" } }, { uploads: true, browser });
    const shot = (path: string) => ({ name: "browser_screenshot_file", input: { path } });
    await w.boot([{ toolCalls: [shot("report.html")] }, { toolCalls: [shot("notes.txt")] }, { text: "Posted the screenshot." }]);
    const asked = w.ask("show me the report");
    mkdirSync(asked.dir, { recursive: true });
    writeFileSync(join(asked.dir, "report.html"), "<h1>Synthetic report</h1>");
    writeFileSync(join(asked.dir, "notes.txt"), "synthetic notes");
    await waitFor(() => w.answered() >= 1, "the answer");
    expect(pages).toEqual([{ conversation: { agentId, roomId: "chan-listed", threadId: asked.threadId }, kind: "html", page: Buffer.from("<h1>Synthetic report</h1>").toString("base64") }]);
    expect([w.uploads, w.uploadTypes]).toEqual([["report.png"], ["image/png"]]);
    expect((await w.rows()).map((row) => [row.tool_name, row.target_path, row.outcome])).toEqual([["browser_screenshot_file", "report.html", "ok"], ["browser_screenshot_file", "notes.txt", "refused"]]);
  });
});

describe.skipIf(url === undefined)("commands in a box (ADR 0071)", () => {
  const command = "mastra_workspace_execute_command";
  const ask = { mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "ask" };
  const run = (line: string, extra: Record<string, unknown> = {}): Step => ({ toolCalls: [{ name: command, input: { command: line, ...extra } }] });
  const commandRows = async (w: World) => (await w.pool.query<{ subject_kind: string; decision: string; outcome: string | null; command_line: string | null; exit_code: number | null; timed_out: boolean | null }>(
    `select subject_kind, decision, outcome, command_line, exit_code, timed_out from ${w.schema}.workspace_actions where tool_name = $1 order by created_at`, [command])).rows;
  const listedAt = (agent: { tools: unknown[] }, call: number) => (agent.tools[call] as { name: string }[] | undefined ?? []).map((tool) => tool.name);

  const onlineRunner = (answer?: Parameters<typeof fakeRunner>[0]) => {
    const runner = fakeRunner(answer);
    const doctor = { isolation: "container" as const, docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "synthetic", browser: false,
      egress: true, runnerRevision: "a".repeat(64), incarnation: "synthetic-incarnation-01", commandImage: "sha256:" + "b".repeat(64), internetCeiling: "full" as string | undefined };
    const revoke = vi.fn<RpcClient["revoke"]>().mockResolvedValue(0);
    const client = runner.commands.client;
    const readDoctor = vi.fn(() => Promise.resolve({ ...doctor }));
    client.doctor = readDoctor;
    client.revoke = revoke;
    runner.commands.settings.internet = { mode: "full", revision: "1".repeat(64) };
    const browser: BrowserRunner = { client, doctor: () => ({ ...doctor }), ready: () => false, lost: () => undefined, answered: () => true, onAnswered: () => undefined };
    return { ...runner, doctor, revoke, readDoctor, browser };
  };
  const publicAccess = { ...ask, internet: "full", allowList: ["docs.example.com", "other.example.org"] };

  it("does not move a scratch command into saved files when Files is enabled during an answer", async () => {
    const runner = fakeRunner();
    const policy = { approvalPolicy: { ...ask, computer: "allow" } };
    const w = await world(policy, { commands: runner.commands, extra: { profile: { tools: [] } } });
    let resume!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    let reached!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    const agent = await w.boot([run("pwd"), { text: "Stopped." }], call => {
      if (call === 1) { reached(); return paused; }
      return undefined;
    });
    w.ask("where");
    await ready;
    try {
      expect((await agent.host.reload({ version: 2, agents: [entry(policy)] }, "request")).outcome).toBe("applied");
    } finally { resume(); }
    await waitFor(() => w.answered() > 0, "changed files access");
    expect(JSON.stringify(agent.prompts[0])).toContain("temporary scratch folder");
    expect([runner.requests.length, w.cards()]).toEqual([0, 0]);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "workspace-command-refused", reason: "files-changed" }));
  });

  it("does not dispatch or create a standing rule from a waiting scratch command card after Files is enabled, and accepts a fresh card", async () => {
    const runner = fakeRunner();
    const policy = { approvalPolicy: ask };
    const w = await world(policy, { commands: runner.commands, extra: { profile: { tools: [] } } });
    const step: Scripted = (prompt) => prompt.includes('"type":"tool-result"') ? { text: "Done." } : run("pwd");
    const agent = await w.boot([step, step, step, run("pwd")]);
    const activeStanding = async () => (await w.pool.query<{ kind: string }>(`select kind from ${w.schema}.workspace_standing_approvals where withdrawn_at is null`)).rows;
    const shownCard = (replyId: string) => w.updates.filter((update) => update.messageId === replyId && w.cardOf(update)).at(-1)?.msg ?? "";
    const tryApproval = async (decision: "approve-thread" | "approve", card: { actionId: string; replyId: string }) => {
      expect(await agent.click(asker, decision, card)).toMatchObject({ outcome: "refused" });
    };

    w.ask("where");
    const stale = await w.cardAt(1, "the scratch command card");
    await waitFor(() => w.answered() === 1, "the paused scratch turn");
    expect(shownCard(stale.replyId)).toContain("temporary scratch folder");
    expect(runner.requests).toHaveLength(0);

    expect((await agent.host.reload({ version: 2, agents: [entry(policy)] }, "request")).outcome).toBe("applied");
    await tryApproval("approve-thread", stale);
    await tryApproval("approve", stale);
    expect([runner.requests.length, await activeStanding()]).toEqual([0, []]);
    expect((await w.rows()).map((row) => row.outcome)).toEqual(["files-changed"]);
    expect(w.logs.filter((line) => line["event"] === "workspace-approval-cancelled")).toMatchObject([{ actionId: stale.actionId, reason: "files-changed" }]);
    expect(w.updates.filter((u) => u.messageId === stale.replyId).at(-1)?.msg).toContain("File access changed. Nothing ran.");

    const asked = w.ask("where now");
    const fresh = await w.cardAt(2, "the fresh command card");
    expect(fresh.actionId).not.toBe(stale.actionId);
    expect(shownCard(fresh.replyId)).not.toContain("temporary scratch folder");
    expect(await agent.click(asker, "approve-thread", fresh)).toEqual({ outcome: "accepted" });
    await w.settled(fresh.replyId);
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]).toMatchObject({ command: "pwd", cwd: "/workspace", files: { includeRoom: true } });
    expect(await activeStanding()).toEqual([{ kind: "computer" }]);

    // Approval for thread files cannot waive the next scratch card in that same thread.
    const scratch = entry(policy, { profile: { tools: [] } });
    expect((await agent.host.reload({ version: 3, agents: [scratch] }, "request")).outcome).toBe("applied");
    w.ask("where again", asked.threadId);
    const again = await w.cardAt(3, "a new scratch card");
    expect(shownCard(again.replyId)).toContain("temporary scratch folder");
    expect(runner.requests).toHaveLength(1);
  });

  it("reports a missing runner observation without claiming that access changed", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: publicAccess }, { ...runner, browser: { ...runner.browser, doctor: () => undefined } });
    const agent = await w.boot([run("pwd"), { text: "Paused." }]);
    w.ask("where");
    await waitFor(() => w.answered() > 0, "missing report");
    expect(JSON.stringify(agent.prompts[0])).toContain("Commands are temporarily unavailable");
    expect([runner.requests.length, w.cards()]).toEqual([0, 0]);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "workspace-command-refused", reason: "runner-unavailable" }));
  });

  it.each(["none", "full"])("refuses a command if the runner changes the turn's internet mode from %s", async (initial) => {
    const runner = onlineRunner();
    runner.doctor.internetCeiling = initial;
    const w = await world({ approvalPolicy: { ...publicAccess, computer: "allow" } }, runner);
    const agent = await w.boot([run("pwd"), { text: "Stopped." }], (call) => {
      // The first prompt already describes the folder. Change the live report before the tool call.
      if (call === 1) runner.doctor.internetCeiling = initial === "full" ? "none" : "full";
      return undefined;
    });
    w.ask("where");
    await waitFor(() => w.answered() > 0, "changed command environment");
    expect(JSON.stringify(agent.prompts[0])).toContain(initial === "full" ? "temporary scratch folder" : "Each command runs in this thread's files");
    expect([runner.requests.length, w.cards()]).toEqual([0, 0]);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "workspace-command-refused", reason: "internet-changed" }));
  });

  it("keeps commands offline on an operator-offline host even with a full agent and runner", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: { ...publicAccess, computer: "allow" } }, { ...runner, offline: true });
    const agent = await w.boot([run("pwd"), { text: "Done." }]);
    w.ask("where");
    await waitFor(() => w.answered() > 0, "operator offline command");
    expect(JSON.stringify(agent.prompts[0])).toContain("Each command runs in this thread's files");
    expect([runner.requests.length, w.cards()]).toEqual([1, 0]);
    expect(runner.requests[0]?.egress).toBeUndefined();
    expect(runner.requests[0]?.files).not.toBe(false);
  });

  it("runs offline without a doctor read when the engine limit falls to none and nothing needs revoking", async () => {
    const runner = onlineRunner();
    // Start offline with a saved choice and no previous grant.
    runner.doctor.internetCeiling = "none";
    const w = await world({ approvalPolicy: { ...publicAccess, computer: "allow" } }, runner);
    await w.boot([run("pwd"), { text: "Done." }]);
    runner.commands.settings.internet = { mode: "none", revision: "2".repeat(64) };
    runner.readDoctor.mockClear().mockRejectedValue(new RunnerError("timeout"));
    w.ask("where");
    await waitFor(() => w.answered() > 0, "offline command");
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]?.egress).toBeUndefined();
    expect(runner.readDoctor).not.toHaveBeenCalled();
  });

  it("keeps the restored agent online when its old removal retry fires", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: publicAccess }, { ...runner, withdrawRetryMs: 1_000 });
    const agent = await w.boot([run("pwd"), { text: "Done." }]);
    runner.revoke.mockRejectedValueOnce(new RunnerError("egress-busy"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect((await agent.host.reload({ version: 2, agents: [] }, "request")).outcome).toBe("applied");
      expect(runner.revoke).toHaveBeenCalledTimes(1);
      expect((await agent.host.reload({ version: 3, agents: [entry({ approvalPolicy: publicAccess })] }, "request")).outcome).toBe("applied");
      expect(runner.revoke).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
    } finally { vi.useRealTimers(); }
    w.ask("where");
    await waitFor(() => w.answered() > 0, "restored command");
    const card = await w.pendingCard();
    expect(card.buttons).toEqual(["Approve", "Deny"]);
    await agent.click(asker, "approve", card);
    await w.settled(card.replyId);
    expect(runner.requests[0]?.egress?.policy.mode).toBe("full");
    expect(runner.revoke).toHaveBeenCalledTimes(2);
  });

  it("retries removal of an online agent at the same epoch on an empty restart", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: publicAccess }, { ...runner, withdrawRetryMs: 60_000 });
    const first = await w.boot([]);
    runner.revoke.mockRejectedValueOnce(new RunnerError("egress-busy"));
    const empty = parseRegistry({ version: 2, agents: [] });
    expect((await first.host.reload(empty, "request")).outcome).toBe("applied");
    await first.stop();
    await w.boot([], undefined, empty);
    expect(runner.revoke).toHaveBeenCalledTimes(2);
    expect(runner.revoke.mock.calls[1]).toEqual(runner.revoke.mock.calls[0]);
  });

  const approvedSites = { ...publicAccess, internet: "allow-list" };
  it.each([
    { change: "public to offline", before: publicAccess, after: { ...ask, internet: "none" } },
    { change: "public to approved sites", before: publicAccess, after: approvedSites },
    { change: "one site removed", before: approvedSites, after: { ...approvedSites, allowList: ["docs.example.com"] } },
  ])("withdraws online access before runner confirmation on $change when the doctor is unreachable", async ({ before, after }) => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: before }, { ...runner, withdrawRetryMs: 1_000 });
    const agent = await w.boot([run("pwd"), run("ls"), { text: "Stopped." }]);
    w.ask("where");
    const first = await w.cardAt(1, "first card");
    w.ask("list", undefined, undefined, "chan-other");
    const second = await w.cardAt(2, "waiting card");
    let active: AbortSignal | undefined, stop!: () => void, confirm!: () => void;
    runner.commands.client.exec = (request, signal) => new Promise((_, reject) => {
      runner.requests.push(request);
      active = signal;
      stop = () => { reject(new RunnerError("timeout")); };
      signal?.addEventListener("abort", stop);
    });
    runner.revoke.mockImplementation(() => new Promise(resolve => { confirm = () => { resolve(1); }; }));
    const clicked = agent.click(asker, "approve", first);
    await until(() => active !== undefined, "blocked online command");
    const epoch = (runner.requests[0]?.egressEpoch ?? 0) + 1;
    runner.readDoctor.mockRejectedValue(new RunnerError("timeout"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await agent.host.reload({ version: 2, agents: [entry({ approvalPolicy: after })] }, "request");
      // Accepted locally while the runner is unreachable.
      const row = await w.actions.internetPolicy(agentId);
      const closed = w.logs.some(line => line["actionId"] === second.actionId && line["reason"] === "internet-changed");
      expect({ aborted: active?.aborted, pending: row?.pending, epoch: row?.epoch, closed }).toEqual({ aborted: true, pending: true, epoch, closed: true });
      expect(runner.revoke).not.toHaveBeenCalled();
      expect(w.updates.some(update => update.messageId === second.replyId && update.final && update.msg.includes("internet access changed"))).toBe(true);
      expect(await agent.click(asker, "approve", second, "chan-other")).toMatchObject({ outcome: "refused" });
      expect(runner.requests).toHaveLength(1);
      runner.readDoctor.mockResolvedValue(runner.doctor);
      await vi.advanceTimersByTimeAsync(1_000);
    } finally { vi.useRealTimers(); stop(); await clicked; }
    await until(() => runner.revoke.mock.calls.length > 0, "revoke in progress");
    expect(await w.actions.internetPolicy(agentId)).toMatchObject({ epoch, pending: true });
    confirm();
    await until(async () => (await w.actions.internetPolicy(agentId))?.pending === false, "confirmed revoke");
    expect(await w.actions.internetPolicy(agentId)).toMatchObject({ epoch, pending: false });
    expect(runner.revoke.mock.calls).toEqual([[{ agentId, incarnation: runner.doctor.incarnation, egressEpoch: epoch }]]);
    expect(runner.requests).toHaveLength(1);
  });

  it("keeps another thread running and its consent intact when one doctor read fails", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: { ...publicAccess, internet: "allow-list" } }, { ...runner, host: { maxInFlightPerAgent: 3 } });
    const agent = await w.boot([run("pwd"), run("ls"), { text: "Unavailable." }, { text: "Done." }, run("pwd"), { text: "Again." }]);
    let start!: () => void, finish!: () => void, active: AbortSignal | undefined;
    const started = new Promise<void>(resolve => { start = resolve; });
    const release = new Promise<void>(resolve => { finish = resolve; });
    const client = runner.commands.client;
    const exec = client.exec.bind(client);
    client.exec = async (request, signal) => { active = signal; start(); await release; return exec(request, signal); };
    const { threadId } = w.ask("where");
    const card = await w.cardAt(1, "first consent");
    const clicked = agent.click(asker, "approve-thread", card);
    await started;
    const before = w.answered();
    const journal = await w.actions.internetPolicy(agentId);
    runner.readDoctor.mockRejectedValueOnce(new RunnerError("timeout"));
    w.ask("list", undefined, undefined, "chan-other");
    try {
      await waitFor(() => w.answered() > before, "one refused action");
      expect(active?.aborted).toBe(false);
      expect(await w.actions.internetPolicy(agentId)).toEqual(journal);
      expect(runner.revoke).not.toHaveBeenCalled();
      expect(w.logs.filter(line => line["event"] === "workspace-command-refused" && line["reason"] === "egress-busy")).toHaveLength(1);
    } finally { finish(); await clicked; }
    await w.settled(card.replyId);
    const answers = w.answered();
    w.ask("where again", threadId);
    await waitFor(() => w.answered() > answers, "standing rule kept");
    expect([w.cards(), runner.requests.length]).toEqual([1, 2]);
  });

  it("explains a pending revoke and logs its epoch without dispatching", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: publicAccess }, runner);
    const agent = await w.boot([run("pwd"), { text: "Waiting." }]);
    runner.doctor.runnerRevision = "c".repeat(64);
    runner.revoke.mockRejectedValue(new RunnerError("egress-busy"));
    w.ask("where");
    await waitFor(() => w.answered() > 0, "pending refusal");
    expect(JSON.stringify(agent.prompts.at(-1)).includes("This agent's internet access is changing. Commands will work again once that finishes.")).toBe(true);
    expect(w.logs.filter(line => line["event"] === "workspace-internet-revoke-failed")).toEqual([{ event: "workspace-internet-revoke-failed", agentId, epoch: 2 }]);
    expect([runner.requests.length, w.cards()]).toEqual([0, 0]);
  });

  it("clamps a saved public agent after restart, withdrawing both tools' consent with one revoke, and keeps chat working", async () => {
    const runner = onlineRunner();
    const browser: BrowserRunner = { client: runner.commands.client, ready: () => true, lost: () => undefined, answered: () => true, onAnswered: () => undefined };
    const w = await world({ approvalPolicy: { ...publicAccess, browser: "allow", fullInternetCommandApproval: "conversation" } }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    const first = await w.boot([run("pwd"), { text: "Listed." }]);
    const { threadId } = w.ask("where");
    const firstCard = await w.cardAt(1, "conversation consent");
    expect(firstCard.buttons).toEqual(["Approve once", "Approve for this thread", "Deny"]);
    await first.click(asker, "approve-thread", firstCard);
    await w.settled(firstCard.replyId);
    await first.stop();
    await w.actions.createStanding({ agentId, roomId: "chan-listed", threadId, requesterUserId: asker.id, approverUserId: asker.id, scope: "thread", kind: "browser" }, 24);
    runner.commands.settings.internet = { mode: "allow-list", hosts: ["docs.example.com", "unused.example.com"], revision: "2".repeat(64) };
    const second = await w.boot([{ text: "Hello." }, run("pwd"), { text: "Done." }]);
    expect(runner.revoke).toHaveBeenCalledTimes(1);
    expect((await w.pool.query(`select kind from ${w.schema}.workspace_standing_approvals where withdrawn_at is null`)).rows).toEqual([]);
    const before = w.answered();
    w.ask("hello");
    await waitFor(() => w.answered() > before, "ordinary chat");
    w.ask("where again", threadId);
    const next = await w.cardAt(2, "new consent");
    const card = w.updates.filter(w.cardOf).at(-1)?.msg.replaceAll("\u200B", "").replaceAll("\\.", ".") ?? "";
    expect(card).toContain("docs.example.com");
    expect(card).not.toMatch(/unused|other/);
    await second.click(asker, "approve", next);
    await w.settled(next.replyId);
    expect(runner.requests.at(-1)?.egress?.policy).toMatchObject({ mode: "allow-list", hosts: ["docs.example.com"] });
    expect(runner.revoke).toHaveBeenCalledTimes(1);
  });

  // ADR 0071 amendment: the browser online through the conversation's proxy, on a fake runner. `next` is where a click lands.
  const webBrowser = (runner: ReturnType<typeof onlineRunner>) => {
    const state = { land: "https://docs.example.com", next: "https://docs.example.com", frame: "https://docs.example.com" };
    const page = () => ({ generation: 1, title: "Title of " + state.land, path: "/path-of-" + new URL(state.land).hostname, origin: state.land });
    const open = vi.fn((request: { url?: string }) => Promise.resolve({ sessionId: "a".repeat(32), network: request.url === undefined ? "none" : "online", answer: page() }));
    const act = vi.fn(({ action }: { action: { tool: string } }) => {
      if (action.tool === "browser_click") state.land = state.next;
      return Promise.resolve(action.tool !== "browser_snapshot" ? page() : { ...page(), snapshot: "Text of " + state.land,
        elements: { "@e1": { role: "link", name: "Go", origin: state.land }, "@f1e2": { role: "button", name: "Pay", origin: state.frame } } });
    });
    const close = vi.fn<(request: unknown) => Promise<{ closed: number }>>(() => Promise.resolve({ closed: 1 }));
    const client = Object.assign(runner.commands.client, { browser: { open, act, close } as unknown as NonNullable<BrowserRunner["client"]["browser"]> });
    const browser: BrowserRunner = { client, pages: new Map(), sessions: () => true, ready: () => true, lost: () => undefined, answered: () => true, onAnswered: () => undefined };
    return { state, open, act, close, browser };
  };
  const web = (verb: string, input: Record<string, unknown> = {}): Step => ({ toolCalls: [{ name: "browser_" + verb, input }] });
  const visit = web("open", { url: "https://docs.example.com/a?token=synthetic-secret" }), done = { text: "Done." };
  const cardText = (w: World) => w.updates.filter(w.cardOf).at(-1)?.msg.replaceAll("\u200B", "").replaceAll("\\.", ".") ?? "";

  it("red 6: asks before each new site on Public internet even on allow, sends nothing first, and keeps the approval to that thread", async () => {
    const runner = onlineRunner(), { browser, open } = webBrowser(runner);
    const w = await world({ approvalPolicy: { ...publicAccess, browser: "allow" } }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    const agent = await w.boot([visit, done, visit, done, visit]);
    const { threadId } = w.ask("read the docs");
    const card = await w.cardAt(1, "the visit card");
    expect([card.buttons, open.mock.calls.length]).toEqual([["Approve", "Deny"], 0]);
    expect(cardText(w)).toMatch(/visit docs.example.com[\s\S]*Address:[\s\S]*docs.example.com\/a[\s\S]*Query keys:[\s\S]*token=[\s\S]*Query length: 22 characters[\s\S]*embed from other sites/);
    expect(cardText(w)).not.toContain("synthetic-secret");
    await agent.click(asker, "approve", card);
    await w.settled(card.replyId);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ url: "https://docs.example.com/a?token=synthetic-secret", egress: { policy: { mode: "full" } } });
    const before = w.answered();
    w.ask("again", threadId);
    await waitFor(() => w.answered() > before, "the approved site");
    expect([w.cards(), open.mock.calls.length]).toEqual([1, 2]);
    w.ask("in another thread");
    await w.cardAt(2, "another thread's card");
  });

  // The whole host in both spellings, the query's key names and its length survive; only a long path is shortened.
  const idn = ["münchen".repeat(7), "zürich".repeat(8), "example.org"].join("."), longHost = "a.".repeat(121) + "example.org";
  it.each([
    ["a long DNS host", `https://${"a".repeat(60)}.${"b".repeat(40)}.registrable-suffix.example/p`, [`${"b".repeat(40)}.registrable-suffix.example`]],
    ["a long IDN host", `https://${idn}/p`, [idn, new URL(`https://${idn}`).hostname]],
    ["a long path with a query", `https://docs.example.com/${"p".repeat(200)}/end?alpha=1&beta=${"x".repeat(50)}`,
      ["docs.example.com/ppp", "…ppp", "ppp/end", "The path is shortened from 205 characters", "Query keys:", "alpha=", "beta=", "Query length: 63 characters"]],
    ["a host and query that inert lengthens", `https://${longHost}/?${"@".repeat(1022)}=`, [longHost, "@".repeat(1022) + "=", "Query length: 1023 characters"]],
  ])("a visit card shows %s whole in its text and its blocks", async (_, url, words) => {
    const runner = onlineRunner(), { browser } = webBrowser(runner);
    const w = await world({ approvalPolicy: { ...publicAccess, browser: "ask" } }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    await w.boot([web("open", { url }), done]);
    w.ask("read it");
    await w.cardAt(1, "the visit card");
    const shown = w.updates.filter(w.cardOf).at(-1);
    const texts = (shown?.blocks ?? []).map(block => (block["text"] as { text?: string } | undefined)?.text ?? ""), blocks = texts.join("\n");
    expect(Math.max(...texts.map(text => text.length))).toBeLessThanOrEqual(3000);
    for (const text of [shown?.msg ?? "", blocks].map(one => one.replaceAll("\u200B", "").replaceAll("\\.", "."))) {
      for (const word of words) expect(text).toContain(word);
      expect(text).not.toContain("x".repeat(10));
    }
  });

  it("red 6: opens a site on Approved sites with no card", async () => {
    const runner = onlineRunner(), { browser, open } = webBrowser(runner);
    runner.doctor.internetCeiling = "allow-list";
    const w = await world({ approvalPolicy: { ...publicAccess, browser: "allow", allowList: ["docs.example.com"] } }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    await w.boot([visit, done]);
    w.ask("read the docs");
    await waitFor(() => w.answered() > 0, "the approved site");
    expect(w.cards()).toBe(0);
    expect(open.mock.calls[0]?.[0]).toMatchObject({ egress: { policy: { mode: "allow-list" } } });
  });

  it("red 7: one Internet change closes the online browser, cancels a waiting visit card and voids every site approval", async () => {
    const runner = onlineRunner(), { browser, open, close } = webBrowser(runner);
    const policy = { ...publicAccess, browser: "allow" };
    const w = await world({ approvalPolicy: policy }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    const agent = await w.boot([visit, done, web("open", { url: "https://other.example.org/" }), web("snapshot"), visit]);
    const { threadId } = w.ask("read the docs");
    const first = await w.cardAt(1, "the visit card");
    await agent.click(asker, "approve", first);
    await w.settled(first.replyId);
    w.ask("and the other site", threadId);
    const waiting = await w.cardAt(2, "the waiting card");
    const next = parseRegistry({ version: 2, agents: [entry({ approvalPolicy: { ...policy, fullInternetCommandApproval: "conversation" } })] });
    const revokes = runner.revoke.mock.calls.length;
    expect((await agent.host.reload(next, "request")).outcome).toBe("applied");
    expect([close.mock.calls.at(-1)?.[0], runner.revoke.mock.calls.length > revokes]).toEqual([{ agentId }, true]);
    expect(await agent.click(asker, "approve", waiting)).toMatchObject({ outcome: "refused" });
    w.ask("the docs again", threadId);
    await w.cardAt(3, "a fresh card for the same site");
    expect([open.mock.calls.length, (await w.rows()).find((row) => row.tool_name === "browser_snapshot")?.outcome]).toEqual([1, "session-ended"]);
  });

  it("red 8: withholds a page whose site no one approved here, its title and path too, after a click, and asks on the next read", async () => {
    const runner = onlineRunner(), { browser, state } = webBrowser(runner);
    state.next = "https://elsewhere.example.net";
    const w = await world({ approvalPolicy: { ...publicAccess, browser: "allow" } }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    const agent = await w.boot([visit, web("snapshot"), web("click", { ref: "@e1" }), web("snapshot")]);
    w.ask("read the docs");
    await agent.click(asker, "approve", await w.cardAt(1, "the visit card"));
    // A second card in the same run is drawn on the first card's message.
    await waitFor(() => cardText(w).includes("visit elsewhere.example.net"), "the next site's card");
    const seen = JSON.stringify(agent.prompts);
    expect(seen).toContain("visit-needed");
    expect(seen).not.toMatch(/of https:\/\/elsewhere|path-of-elsewhere/);
    expect((await w.rows()).find((row) => row.tool_name === "browser_click")?.outcome).toBe("visit-needed");
  });

  it.each(["ask", "allow"])("red 9: a write into an embedded frame names the frame's own site and asks for it under %s", async (mode) => {
    const runner = onlineRunner(), { browser, state, act } = webBrowser(runner);
    state.frame = "https://frame.example.org";
    const w = await world({ approvalPolicy: { ...publicAccess, browser: mode } }, { commands: runner.commands, browser: { ...runner.browser, ...browser } });
    const agent = await w.boot([visit, web("snapshot"), web("click", { ref: "@f1e2" })]);
    w.ask("pay");
    await agent.click(asker, "approve", await w.cardAt(1, "the visit card"));
    await waitFor(() => cardText(w).includes("on frame.example.org"), "the frame's card");
    expect(act.mock.calls.map(([request]) => request.action.tool)).toEqual(["browser_snapshot"]);
  });

  it("uses the lower runner maximum, and sends no thread files into an online box even with Files on", async () => {
    const runner = onlineRunner();
    runner.doctor.internetCeiling = "allow-list";
    const w = await world({ approvalPolicy: publicAccess }, runner);
    const agent = await w.boot([run("pwd"), { text: "Done." }, run("pwd"), { text: "Again." }]);
    runner.readDoctor.mockClear();
    const { threadId } = w.ask("where");
    const card = await w.cardAt(1, "approved sites");
    await agent.click(asker, "approve-thread", card);
    await w.settled(card.replyId);
    expect(runner.requests[0]).toMatchObject({ files: false, egress: { policy: { mode: "allow-list", hosts: publicAccess.allowList } } });
    const before = w.answered();
    w.ask("where again", threadId);
    await waitFor(() => w.answered() > before, "standing consent");
    expect([w.cards(), runner.requests.length]).toEqual([1, 2]);
    expect(runner.readDoctor).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "unknown", "allow-list"])("stays offline with runner limit %s and no selected sites", async (limit) => {
    const runner = onlineRunner();
    runner.doctor.internetCeiling = limit;
    runner.commands.settings.internet.hosts = ["unused.example.com"];
    const w = await world({ approvalPolicy: { ...publicAccess, computer: "allow", allowList: [] } }, runner);
    await w.boot([run("pwd"), { text: "Done." }]);
    w.ask("where");
    await waitFor(() => w.answered() > 0, "offline answer");
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]?.egress).toBeUndefined();
  });

  it("asks for every public command even on allow and never repeats a stale one offline", async () => {
    const runner = onlineRunner(() => { throw new RunnerError("policy-stale", true); });
    const w = await world({ approvalPolicy: { ...publicAccess, computer: "allow" } }, runner);
    const agent = await w.boot([run("pwd"), { text: "Stopped." }, run("pwd"), { text: "Stopped again." }]);
    const { threadId } = w.ask("where");
    await waitFor(() => w.answered() > 0, "public approval");
    const card = await w.pendingCard();
    expect([card.buttons, runner.requests.length]).toEqual([["Approve", "Deny"], 0]);
    const reads = runner.readDoctor.mock.calls.length;
    await agent.click(asker, "approve", card);
    await w.settled(card.replyId);
    expect(runner.requests).toHaveLength(1);
    expect(runner.requests[0]?.egress?.policy.mode).toBe("full");
    expect(runner.readDoctor.mock.calls.length).toBeGreaterThan(reads);
    expect(runner.revoke).toHaveBeenCalledTimes(1);
    w.ask("again", threadId);
    await w.cardAt(2, "fresh card");
    expect(runner.requests).toHaveLength(1);
  });

  it("closes a waiting command when the runner revision changes and accepts only a fresh card", async () => {
    const runner = onlineRunner();
    const w = await world({ approvalPolicy: publicAccess }, runner);
    const agent = await w.boot([run("pwd"), run("ls"), { text: "Done." }]);
    w.ask("where");
    const first = await w.cardAt(1, "first card");
    runner.doctor.runnerRevision = "c".repeat(64);
    w.ask("list");
    const fresh = await w.cardAt(2, "fresh consent");
    expect((await w.rows())[0]?.outcome).not.toBeNull();
    expect(w.updates.some(update => update.messageId === first.replyId && update.msg.includes("This agent's internet access changed, so this request was cancelled. Ask again."))).toBe(true);
    expect(w.logs.some(line => line["actionId"] === first.actionId && line["reason"] === "internet-changed")).toBe(true);
    await agent.click(asker, "approve", first);
    expect(runner.requests).toHaveLength(0);
    await agent.click(asker, "approve", fresh);
    await w.settled(fresh.replyId);
    expect(runner.requests.map(r => r.egress?.policy.runnerRevision)).toEqual([runner.doctor.runnerRevision]);
  });

  it("aborts a dispatched online call before revoking its epoch on a downgrade", async () => {
    const runner = onlineRunner();
    let started!: () => void, stop!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    let sent: AbortSignal | undefined;
    runner.commands.client.exec = (request, signal) => {
      runner.requests.push(request);
      sent = signal;
      started();
      return new Promise((_, reject) => {
        stop = () => { reject(new RunnerError("timeout")); };
        signal?.addEventListener("abort", stop);
      });
    };
    const w = await world({ approvalPolicy: publicAccess }, runner);
    const agent = await w.boot([run("pwd"), { text: "Stopped." }]);
    w.ask("where");
    const card = await w.cardAt(1, "public command");
    const clicked = agent.click(asker, "approve", card);
    await waiting;
    let aborted = false;
    runner.revoke.mockImplementation(() => { aborted = sent?.aborted === true; return Promise.resolve(0); });
    await agent.host.reload({ version: 2, agents: [entry({ approvalPolicy: ask })] }, "request");
    stop();
    await clicked;
    expect(aborted).toBe(true);
    expect(runner.revoke.mock.calls[0]?.[0].egressEpoch).toBeGreaterThan(runner.requests[0]?.egressEpoch ?? 0);
  });

  it("retries a pending revoke at restart and requires fresh consent after Commands returns", async () => {
    const runner = onlineRunner();
    const approvalPolicy = { ...publicAccess, internet: "allow-list" };
    const w = await world({ approvalPolicy }, { ...runner, withdrawRetryMs: 60_000 });
    const first = await w.boot([run("pwd"), { text: "Listed." }, { text: "Hello." }]);
    const { threadId } = w.ask("where");
    const card = await w.cardAt(1, "first consent");
    await first.click(asker, "approve-thread", card);
    await w.settled(card.replyId);
    runner.revoke.mockRejectedValueOnce(new RunnerError("egress-busy"));
    const disabled = parseRegistry({ version: 2, agents: [entry({ approvalPolicy: { ...approvalPolicy, computer: "off" } })] });
    expect((await first.host.reload(disabled, "request")).outcome).toBe("applied");
    expect(runner.revoke).toHaveBeenCalledTimes(1);
    const before = w.answered();
    w.ask("hello");
    await waitFor(() => w.answered() > before, "chat while pending");
    await first.stop();
    const second = await w.boot([run("pwd"), { text: "Done." }], undefined, disabled);
    expect(runner.revoke).toHaveBeenCalledTimes(2);
    expect(runner.revoke.mock.calls[1]).toEqual(runner.revoke.mock.calls[0]);
    expect((await second.host.reload({ version: 3, agents: [entry({ approvalPolicy })] }, "request")).outcome).toBe("applied");
    w.ask("where now", threadId);
    await w.cardAt(2, "restored consent");
    expect(runner.requests).toHaveLength(1);
  });

  it("pauses a command on one consent card, runs exactly the checked request once approved for the conversation, then runs the next under that approval, its output scrubbed and untrusted", async () => {
    let root = "";
    const runner = fakeRunner(() => ({ exitCode: 0, timedOut: false, stdout: `${root}/notes.txt:3\ntoken ${token}\n`, stderr: "", truncated: false, durationMs: 12 }));
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    root = w.root;
    const agent = await w.boot([run("grep -c needle notes.txt | tail -1"), { text: "Counted." }, run("ls", { cwd: "../_room" }), { text: "Listed." }]);
    const asked = w.ask("count them");
    const card = await w.cardAt(1, "the command card");
    expect(listedAt(agent, 0)).toContain(command);
    expect(listedAt(agent, 0).filter((name) => name === "mastra_workspace_get_process_output" || name === "mastra_workspace_kill_process")).toEqual([]);
    expect(card.buttons).toEqual(["Approve once", "Approve for this thread", "Always in this room", "Deny"]);
    const shown = w.updates.find(w.cardOf)?.msg ?? "";
    expect([shown.startsWith("Let files-bot run this command?\n\n"), shown.replaceAll("\u200B", "").includes("grep -c needle notes.txt | tail -1"), runner.requests.length]).toEqual([true, true, 0]);
    expect(await agent.click(asker, "approve-thread", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    const before = w.answered();
    w.ask("list the room", asked.threadId);
    await waitFor(() => w.answered() > before, "the second command");
    // The command and folder the hook checked, never Mastra's rewrite of the pipeline; the room's files mounted read-only.
    const files = { room: [agentId, roomKey("chan-listed")], thread: threadKey("chan-listed", asked.threadId), includeRoom: true };
    expect(runner.requests).toEqual([
      { conversation: { agentId, roomId: "chan-listed", threadId: asked.threadId }, command: "grep -c needle notes.txt | tail -1", files, cwd: "/workspace", timeoutSeconds: 30, fileBytes: expect.any(Number) as number },
      { conversation: { agentId, roomId: "chan-listed", threadId: asked.threadId }, command: "ls", files, cwd: "/workspace/_room", timeoutSeconds: 30, fileBytes: expect.any(Number) as number },
    ]);
    expect(await commandRows(w)).toEqual([
      { subject_kind: "command", decision: "approved", outcome: "ok", command_line: "grep -c needle notes.txt | tail -1", exit_code: 0, timed_out: false },
      { subject_kind: "command", decision: "standing", outcome: "ok", command_line: "ls", exit_code: 0, timed_out: false },
    ]);
    expect(approvals(agent.prompts.at(-1))).toEqual([[command, "approved-by-click"], [command, "standing-approval"]]);
    const sent = JSON.stringify(agent.prompts.at(-1));
    expect([sent.includes(w.root), sent.includes(token), sent.includes("<workspace>/notes.txt:3"), sent.includes(untrustedNote)]).toEqual([false, false, true, true]);
    // No log line carries the command's text.
    expect(JSON.stringify(w.logs).includes("needle")).toBe(false);
  });

  it("refuses a command with no card when its folder, time limit, the runner or the room's limit says no, and lists no command tool in a room outside its list", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: { ...ask, computerRoomIds: ["chan-listed"] } }, { commands: runner.commands, settings: { maxBytes: 8192, maxReadBytes: 10 * 1024 * 1024 } });
    const agent = await w.boot([run("ls", { cwd: "../../.." }), run("sleep 1", { timeout: 999 }), { text: "Refused twice." }, run("ls"), { text: "Unavailable." }, run("ls"), { text: "Full." }, { text: "Not here." }]);
    w.ask("try two commands");
    await waitFor(() => w.answered() === 1, "the first answer");
    runner.state.healthy = false;
    w.ask("try while the runner is down");
    await waitFor(() => w.answered() === 2, "the second answer");
    runner.state.healthy = true;
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true });
    writeFileSync(join(room, "full.txt"), "f".repeat(8192));
    w.ask("try with the room full");
    await waitFor(() => w.answered() === 3, "the third answer");
    w.ask("try in another room", undefined, undefined, "chan-other");
    await waitFor(() => w.answered() === 4, "the fourth answer");
    expect([w.cards(), runner.requests.length, listedAt(agent, 0).includes(command), listedAt(agent, 7).includes(command)]).toEqual([0, 0, true, false]);
    expect((await commandRows(w)).map((row) => row.outcome)).toEqual(["path-refused", "refused", "unavailable", "quota-exceeded"]);
    expect(w.logs.filter((line) => line["event"] === "workspace-command-refused").map((line) => line["reason"])).toEqual(["command-cwd-invalid", "command-timeout-invalid", "runner-unavailable", "quota-exceeded"]);
    const sent = JSON.stringify(agent.prompts);
    for (const line of ["that folder is outside", "at most 30 seconds", "runner cannot be reached", "reached their storage limit"]) expect(sent).toContain(line);
  });

  it("turned off by a reload, ends the agent's command approvals and open command cards for good and lists no command tool", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    const agent = await w.boot([run("ls"), { text: "Listed." }, run("pwd"), { text: "No commands now." }]);
    w.ask("list");
    const first = await w.cardAt(1, "the first card");
    expect(await agent.click(asker, "approve-room", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    w.ask("where am I", undefined, undefined, "chan-listed", other);
    const second = await w.cardAt(2, "the second card");
    expect((await agent.host.reload({ version: 2, agents: [entry({ approvalPolicy: { ...ask, computer: "off" } })] }, "request")).outcome).toBe("applied");
    await waitFor(() => w.updates.some((update) => update.messageId === second.replyId && update.final === true), "the closed card");
    expect(w.updates.filter((update) => update.messageId === second.replyId).at(-1)?.msg).toBe("Running commands was turned off for this agent, so this request was cancelled.");
    expect(await agent.click(other, "approve", second)).toEqual({ outcome: "refused", reason: "unknown-approval" });
    const rules = (await w.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals order by created_at`)).rows;
    expect([rules, (await commandRows(w)).map((row) => row.outcome)]).toEqual([[{ kind: "computer", reason: "policy-changed" }], ["ok", "commands-disabled"]]);
    const before = w.answered();
    w.ask("list again");
    await waitFor(() => w.answered() > before, "the answer after the reload");
    expect([listedAt(agent, agent.tools.length - 1).includes(command), runner.requests.length]).toEqual([false, 1]);
  });

  it("ends a held retirement's command cards and rules when its policy falls to off, never at allow to ask, and applies another agent's update in the same reload (ADR 0082)", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    const agent = await w.boot([run("ls"), { text: "Listed." }, run("pwd")]);
    w.ask("list");
    const first = await w.cardAt(1, "the first card");
    expect(await agent.click(asker, "approve-room", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    w.ask("where am I", undefined, undefined, "chan-listed", other);
    const second = await w.cardAt(2, "the second card");
    // Another agent, not running, whose instructions each reload changes.
    const sibling = (instructions: string) => ({
      agent: { agentId: "sibling-agent", userId: "bot-sibling-1", username: "sibling-bot", ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: "/run/secrets/sibling-bot", profile: { instructions },
    });
    // The page source holds this agent's retirement (its tombstone could not be written) and caps its computer.
    const held = async (version: number, computer: string) => {
      expect((await agent.host.reload({ version, agents: [entry({ approvalPolicy: { ...ask, computer } }), sibling(`Version ${String(version)}.`)] }, "source", new Set(), undefined, new Set([agentId]))).outcome).toBe("applied");
      expect(agent.host.registry().agents.find((one) => one.agent.agentId === "sibling-agent")?.profile?.instructions).toBe(`Version ${String(version)}.`);
      expect(agent.host.presences.get(agentId)?.state.stopped).toBe(true);
    };
    const state = async () => [
      (await w.pool.query<{ reason: string | null }>(`select withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals where kind = 'computer'`)).rows.map((row) => row.reason),
      (await commandRows(w)).map((row) => row.outcome),
    ];
    await held(2, "allow");
    await held(3, "ask");
    expect(await state()).toEqual([[null], ["ok", null]]);
    await held(4, "allow");
    await held(5, "off");
    await waitFor(() => w.updates.some((update) => update.messageId === second.replyId && update.final === true), "the closed card");
    expect(await state()).toEqual([["policy-changed"], ["ok", "commands-disabled"]]);
    expect(w.logs.some((line) => line["event"] === "workspace-approval-cancelled" && line["actionId"] === second.actionId && line["reason"] === "commands-disabled")).toBe(true);
  });

  it.each([false, true])("runs online with an unzoned or sandbox-enabled connector, then revokes on a zone edit (zoned %s)", async zoned => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record for the test agent.")).toMatchObject({ ok: true });
    const zone = ["zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "listed"];
    if (zoned) expect(await fixture.command(...zone, "--sandbox")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const runner = onlineRunner();
    const extra = { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } };
    const w = await world({ approvalPolicy: { ...publicAccess, computer: "allow", connectorWorkspaceApproval: "conversation" } }, { connectors, extra, commands: runner.commands, browser: runner.browser });
    const agent = await w.boot([run("echo first"), { text: "First done." }, run("echo second"), { text: "Second done." }]);
    w.ask("run first");
    const first = await w.cardAt(1, "the online command");
    expect([first.buttons, runner.requests.length]).toEqual([["Approve", "Deny"], 0]);
    expect(await agent.click(asker, "approve", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    expect(runner.requests[0]?.egress?.policy.mode).toBe("full");
    expect(runner.requests[0]?.files).toBe(false);
    expect(await fixture.command(...zone)).toMatchObject({ ok: true });
    expect(connectors.runtime.zones()[0]?.sandbox).toBeUndefined();
    await until(async () => runner.revoke.mock.calls.length > 0 && (await w.actions.internetPolicy(agentId))?.pending === false, "the connector zone withdrawal");
    w.ask("run second");
    const second = await w.cardAt(2, "the offline command");
    expect(second.buttons).toEqual(["Approve", "Deny"]);
    expect(await agent.click(asker, "approve", second)).toEqual({ outcome: "accepted" });
    await w.settled(second.replyId);
    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1]?.egress).toBeUndefined();
    expect(runner.revoke).toHaveBeenCalledTimes(1);
  });

  it("revokes internet when a connector is added and asks once per offline command even under computer allow", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "listed")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const runner = onlineRunner();
    const policy = { approvalPolicy: { ...publicAccess, roomSaves: "allow", computer: "allow" } };
    const w = await world(policy, { connectors, commands: runner.commands, browser: runner.browser });
    const agent = await w.boot([run("echo first"), { text: "First done." }, run("echo second"), { text: "Second done." }]);
    const connected = entry(policy, { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } });
    expect((await agent.host.reload({ version: 2, agents: [connected] }, "request")).outcome).toBe("applied");
    expect(runner.revoke).toHaveBeenCalledTimes(1);
    const asked = w.ask("run first");
    const first = await w.cardAt(1, "the first once-only command card");
    expect([first.buttons, runner.requests.length]).toEqual([["Approve", "Deny"], 0]);
    const scopes = async () => (await w.pool.query<{ subject_kind: string; offered_scopes: string; decision: string; outcome: string | null }>(
      `select subject_kind, offered_scopes, decision, outcome from ${w.schema}.workspace_actions where tool_name = $1 order by created_at`, [command])).rows;
    expect(await scopes()).toEqual([{ subject_kind: "command", offered_scopes: "once", decision: "pending", outcome: null }]);
    expect(await agent.click(asker, "approve-thread", first)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(await agent.click(asker, "approve-room", first)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect(runner.requests.length).toBe(0);
    expect(await agent.click(asker, "approve", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    expect([runner.requests.map((req) => req.command), (await w.pool.query(`select 1 from ${w.schema}.workspace_standing_approvals`)).rowCount]).toEqual([["echo first"], 0]);
    expect(runner.requests[0]?.egress).toBeUndefined();
    expect(runner.requests[0]?.files).not.toBe(false);
    w.ask("run second", asked.threadId);
    const second = await w.cardAt(2, "the second once-only command card");
    expect([second.actionId !== first.actionId, second.buttons, runner.requests.length]).toEqual([true, ["Approve", "Deny"], 1]);
    expect(await scopes()).toEqual([
      { subject_kind: "command", offered_scopes: "once", decision: "approved", outcome: "ok" },
      { subject_kind: "command", offered_scopes: "once", decision: "pending", outcome: null },
    ]);
  });

  it("keeps room-save and computer standing approvals strictly separate, never waives deletes, and withdraws only computer rules via workspace_withdraw_command_approval (M2)", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    const agent = await w.boot([
      roomSave("first.md"), { text: "Saved first." },
      run("echo one"), { text: "Ran one." },
      { toolCalls: [{ name: "mastra_workspace_delete", input: { path: "victim.md" } }] }, { text: "Kept victim." },
      { toolCalls: [{ name: "workspace_withdraw_command_approval", input: {} }] }, { text: "Withdrew computer." },
      roomSave("second.md"), { text: "Saved second." },
      run("echo two"), { text: "Asked two." },
    ]);
    // 1. Grant a room-save standing rule ("Always in this room").
    w.ask("save first");
    const saveCard = await w.cardAt(1, "room-save card");
    expect(await agent.click(asker, "approve-room", saveCard)).toEqual({ outcome: "accepted" });
    await w.settled(saveCard.replyId);
    // 2. Command MUST still pause on its own card (room-save never waives computer).
    w.ask("run one");
    const cmdCard = await w.cardAt(2, "command card not waived by room-save");
    expect(runner.requests.length).toBe(0);
    expect(await agent.click(asker, "approve-room", cmdCard)).toEqual({ outcome: "accepted" });
    await w.settled(cmdCard.replyId);
    expect(runner.requests.map((r) => r.command)).toEqual(["echo one"]);
    // 3. Delete MUST still pause even with both room-save and computer standing rules active.
    const delAsked = w.ask("delete victim");
    mkdirSync(delAsked.dir, { recursive: true });
    writeFileSync(join(delAsked.dir, "victim.md"), "Synthetic victim.");
    const delCard = await w.cardAt(3, "delete card not waived by computer or room-save");
    expect(await agent.click(asker, "deny", delCard)).toEqual({ outcome: "accepted" });
    await w.settled(delCard.replyId);
    // 4. Withdraw ONLY computer rules via workspace_withdraw_command_approval: room-save stays active.
    const beforeWithdraw = w.answered();
    w.ask("stop running commands without asking");
    await waitFor(() => w.answered() > beforeWithdraw, "withdraw tool answer");
    expect(w.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "user-withdrawn")).toBe(true);
    const standing = (await w.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals order by created_at`)).rows;
    expect(standing).toEqual([{ kind: "room-save", reason: null }, { kind: "computer", reason: "user-withdrawn" }]);
    // 5. Room-save still runs under standing approval (no new card), while command pauses on card 4.
    const beforeSecondSave = w.answered();
    w.ask("save second");
    await waitFor(() => w.answered() > beforeSecondSave, "room-save still waived");
    expect(w.cards()).toBe(3);
    w.ask("run two");
    await w.cardAt(4, "command card after computer withdrawal");
    expect(runner.requests.length).toBe(1);
    // 6. Reverse direction: withdraw room-save, grant computer, confirm room-save MUST pause.
    await w.actions.withdrawStanding(agentId, "chan-listed", asker.id, "room-save");
    await w.actions.createStanding({ agentId, roomId: "chan-listed", threadId: "t-rev", requesterUserId: asker.id, approverUserId: asker.id, scope: "room", kind: "computer" }, 24);
    expect(await w.actions.activeStanding({ agentId, roomId: "chan-listed", threadId: "t-rev", requesterUserId: asker.id, policy: { mode: "asker", approverUserIds: [] }, kind: "room-save" })).toBeUndefined();
    expect(await w.actions.activeStanding({ agentId, roomId: "chan-listed", threadId: "t-rev", requesterUserId: asker.id, policy: { mode: "asker", approverUserIds: [] }, kind: "computer" })).toBeTypeOf("string");
  });

  it("scrubs secrets, emails, host root, backticks, line breaks, bidi controls and mentions before persisting command_line or rendering the card (M3)", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    const dirty = `echo ${token} ${email} ${w.root}/file \`\`\`breakout\r\n\u202e@everyone`;
    const agent = await w.boot([run(dirty), { text: "Ran dirty." }]);
    w.ask("run dirty command");
    const card = await w.cardAt(1, "scrubbed command card");
    const update = w.updates.filter((u) => u.messageId === card.replyId && w.cardOf(u)).at(-1)!;
    const cardJson = JSON.stringify([update.msg, update.blocks]);
    const [pendingRow] = await commandRows(w);
    const dbLine = pendingRow?.command_line ?? "";
    expect([dbLine.includes("[redacted_secret]"), dbLine.includes("[redacted_email]"), dbLine.includes("<workspace>/file")]).toEqual([true, true, true]);
    for (const forbidden of [token, email, w.root, realpathSync(w.root), "\r", "\n", "\u202e"]) expect(dbLine).not.toContain(forbidden);
    expect([cardJson.includes("[redacted_secret]"), cardJson.includes("[redacted_email]"), cardJson.replaceAll("\u200B", "").includes("<workspace>/file"), cardJson.includes("<\u200Bworkspace>/file"), cardJson.includes("@\u200Beveryone")]).toEqual([true, true, true, true, true]);
    for (const forbidden of [token, email, w.root, realpathSync(w.root), "\u202e", "```breakout", "@everyone"]) expect(cardJson).not.toContain(forbidden);
    expect(update.msg.split("```").length).toBe(3);
    expect(await agent.click(asker, "approve", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    const logsText = JSON.stringify(w.logs);
    for (const forbidden of [token, email, w.root, realpathSync(w.root), "breakout", "everyone"]) expect(logsText).not.toContain(forbidden);
  });

  it("refuses background, empty, oversize and NUL-byte commands pre-card (M11)", async () => {
    expect(commandSubject.canonical({ toolName: command, args: { command: "echo bg", background: true } })).toEqual({ ok: false, reason: "command-background" });
    for (const bad of ["", "   ", "x".repeat(4097), "echo hi\0there"]) {
      expect(commandSubject.canonical({ toolName: command, args: { command: bad } })).toEqual({ ok: false, reason: "command-invalid" });
    }
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    await w.boot([
      run("   "),
      run("x".repeat(4097)),
      run("echo hi\0there"),
      { text: "Invalid three." },
      run("echo bg", { background: true }),
      { text: "No background." },
    ]);
    w.ask("try invalid commands");
    await waitFor(() => w.answered() === 1, "invalid commands answered");
    expect([w.cards(), runner.requests.length]).toEqual([0, 0]);
    expect(w.logs.filter((line) => line["event"] === "workspace-command-refused").map((line) => line["reason"])).toEqual([
      "command-invalid", "command-invalid", "command-invalid",
    ]);
    expect((await commandRows(w)).map((row) => row.outcome)).toEqual(["refused", "refused", "refused"]);
    w.ask("try background command");
    await waitFor(() => w.answered() === 2, "background command answered");
    expect([w.cards(), runner.requests.length]).toEqual([0, 0]);
  });

  it("refuses a command pre-card when the room reaches maxInodes while bytes stay below maxBytes (M12)", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands, settings: { maxBytes: 1024 * 1024, maxInodes: 5, maxReadBytes: 10 * 1024 * 1024 } });
    const room = roomDir(w.root, agentId, "chan-listed");
    mkdirSync(room, { recursive: true });
    for (let i = 0; i < 5; i += 1) writeFileSync(join(room, `f${String(i)}.txt`), "a");
    await w.boot([run("echo over-inodes"), { text: "Over inodes." }]);
    w.ask("try over inode quota");
    await waitFor(() => w.answered() === 1, "inode quota answered");
    expect([w.cards(), runner.requests.length]).toEqual([0, 0]);
    expect(w.logs.filter((line) => line["event"] === "workspace-command-refused").map((line) => line["reason"])).toEqual(["quota-exceeded"]);
    expect((await commandRows(w)).map((row) => row.outcome)).toEqual(["quota-exceeded"]);
  });

  it("refuses drifted args_sha256 and replays of an already-consumed command approval even with standing approval active (M1)", async () => {
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { commands: runner.commands });
    const first = await w.boot([run("echo first"), run("echo drifted"), { text: "Done." }]);
    w.ask("run first", undefined, undefined, "chan-listed", other);
    const b = await w.cardAt(1, "first command card");
    w.ask("run drifted");
    const a = await w.cardAt(2, "drifted command card");
    await w.pool.query(`update ${w.schema}.workspace_actions set args_sha256 = $1 where action_id = $2`, ["0".repeat(64), a.actionId]);
    const ended = async (replyId: string) => {
      await waitFor(() => w.updates.some((u) => u.messageId === replyId && u.final === true), "resumed refusal");
      expect(w.updates.filter((u) => u.messageId === replyId).at(-1)?.msg).toContain("no longer matches what was approved");
    };
    expect(await first.click(asker, "approve-room", a)).toEqual({ outcome: "accepted" });
    await ended(a.replyId);
    await first.stop();
    const second = await w.boot([run("echo replay"), { text: "Ran twice." }]);
    expect(await second.click(other, "approve-room", b)).toEqual({ outcome: "accepted" });
    await ended(b.replyId);
    expect([w.refusals(), runner.requests.map((r) => r.command)]).toEqual([2, ["echo first"]]);
    expect((await commandRows(w)).map((row) => [row.decision, row.outcome])).toEqual([["approved", "ok"], ["approved", "replay-refused"]]);
  });

  it("scrubs command output before Mastra writes mastra_workflow_snapshot on a same-step sibling pause (M4)", async () => {
    let root = "";
    const runner = fakeRunner(() => ({ exitCode: 0, timedOut: false, stdout: `${root}/secret.txt ${token} ${email}\n`, stderr: "", truncated: false, durationMs: 5 }));
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "allow" } }, { commands: runner.commands });
    root = w.root;
    await w.boot([{ toolCalls: [{ name: command, input: { command: "echo leak" } }, { name: write, input: { path: "../_room/pause.md", content: "Synthetic." } }] }]);
    w.ask("run command and pause on room save");
    await w.cardAt(1, "sibling room-save card");
    const snapshots = (await w.pool.query<Record<string, unknown>>(`select * from ${w.schema}.mastra_workflow_snapshot`)).rows;
    expect(snapshots.length).toBeGreaterThan(0);
    const snapText = JSON.stringify(snapshots);
    expect([snapText.includes("<workspace>/secret.txt"), snapText.includes("[redacted_secret]"), snapText.includes("[redacted_email]")]).toEqual([true, true, true]);
    for (const forbidden of [w.root, realpathSync(w.root), token, email]) expect(snapText).not.toContain(forbidden);
  });

  it("sanitizes the thread folder immediately after a command runs and logs workspace-command-sanitized (M8)", async () => {
    let root = "";
    const outside = mkdtempSync(join(tmpdir(), "workspace-outside-"));
    cleanups.push(() => { rmSync(outside, { recursive: true, force: true }); return Promise.resolve(); });
    const runner = fakeRunner((req) => {
      const dir = threadDir(root, agentId, req.conversation.roomId, req.conversation.threadId);
      mkdirSync(join(dir, "locked"), { recursive: true });
      writeFileSync(join(dir, "setid.sh"), "#!/bin/sh\n");
      chmodSync(join(dir, "setid.sh"), 0o4755);
      chmodSync(join(dir, "locked"), 0o000);
      execFileSync("mkfifo", [join(dir, "pipe")]);
      symlinkSync(outside, join(dir, "escape"));
      return { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "", truncated: false, durationMs: 5 };
    });
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "allow" } }, { commands: runner.commands });
    root = w.root;
    await w.boot([run("touch hostile"), { text: "Ran." }]);
    const asked = w.ask("run hostile command");
    await waitFor(() => w.answered() === 1, "hostile command finished");
    expect([lstatSync(join(asked.dir, "locked")).mode & 0o777, lstatSync(join(asked.dir, "setid.sh")).mode & 0o7777]).toEqual([0o700, 0o755]);
    expect([lstatSync(join(asked.dir, "pipe"), { throwIfNoEntry: false }), lstatSync(join(asked.dir, "escape"), { throwIfNoEntry: false })]).toEqual([undefined, undefined]);
    expect(w.logs.some((line) => line["event"] === "workspace-command-sanitized" && line["removed"] === 2 && line["fixed"] === 2 && line["complete"] === true)).toBe(true);
  });

  it("withdraws computer standing rules and closes open command cards before token revocation on retirement and on reload removal (P2-1)", async () => {
    // (a) Seat retirement: close card and withdraw computer rule BEFORE /api/v1/logout.
    const r1 = fakeRunner();
    const w1 = await world({ approvalPolicy: ask }, { commands: r1.commands });
    const a1 = await w1.boot([run("echo one"), { text: "One." }, run("echo two")]);
    w1.ask("run one");
    const c1 = await w1.cardAt(1, "retire standing card");
    expect(await a1.click(asker, "approve-room", c1)).toEqual({ outcome: "accepted" });
    await w1.settled(c1.replyId);
    w1.ask("run two", undefined, undefined, "chan-listed", other);
    const c2 = await w1.cardAt(2, "retire pending card");
    expect((await a1.host.reload({ version: 2, agents: [] }, "source", new Set([agentId]))).outcome).toBe("applied");
    await waitFor(() => w1.logs.some((line) => line["event"] === "token-agent-retire" && line["outcome"] === "released"), "retirement settled");
    const closeIdx = w1.events.indexOf(`final:${c2.replyId}`);
    const logoutIdx = w1.events.indexOf("logout");
    expect([closeIdx >= 0, logoutIdx > closeIdx]).toEqual([true, true]);
    expect(w1.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "tool-changed")).toBe(true);
    expect(w1.logs.some((line) => line["event"] === "workspace-approval-cancelled" && line["actionId"] === c2.actionId && line["reason"] === "commands-disabled")).toBe(true);
    const rules1 = (await w1.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w1.schema}.workspace_standing_approvals`)).rows;
    expect([rules1, (await commandRows(w1)).map((row) => row.outcome)]).toEqual([[{ kind: "computer", reason: "tool-changed" }], ["ok", "commands-disabled"]]);

    // (b) Static registry reload removal (no retire set): also withdraws computer rule and closes pending command card.
    const r2 = fakeRunner();
    const w2 = await world({ approvalPolicy: ask }, { commands: r2.commands });
    const a2 = await w2.boot([run("echo one"), { text: "One." }, run("echo two")]);
    w2.ask("run one");
    const d1 = await w2.cardAt(1, "remove standing card");
    expect(await a2.click(asker, "approve-room", d1)).toEqual({ outcome: "accepted" });
    await w2.settled(d1.replyId);
    w2.ask("run two", undefined, undefined, "chan-listed", other);
    const d2 = await w2.cardAt(2, "remove pending card");
    expect((await a2.host.reload({ version: 2, agents: [] }, "request")).outcome).toBe("applied");
    expect(w2.updates.some((u) => u.messageId === d2.replyId && u.final === true)).toBe(true);
    expect(w2.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "tool-changed")).toBe(true);
    expect(w2.logs.some((line) => line["event"] === "workspace-approval-cancelled" && line["actionId"] === d2.actionId && line["reason"] === "commands-disabled")).toBe(true);
    const rules2 = (await w2.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w2.schema}.workspace_standing_approvals`)).rows;
    expect([rules2, (await commandRows(w2)).map((row) => row.outcome)]).toEqual([[{ kind: "computer", reason: "tool-changed" }], ["ok", "commands-disabled"]]);
  });

  it("permanently withdraws pre-existing computer standing rules when a connector is attached and never revives them if detached (P2-2)", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "listed")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const runner = fakeRunner();
    const w = await world({ approvalPolicy: ask }, { connectors, commands: runner.commands });
    const agent = await w.boot([run("echo before"), { text: "Before." }, run("echo after-detach"), { text: "After." }]);
    w.ask("run before connector");
    const first = await w.cardAt(1, "pre-connector command card");
    expect(await agent.click(asker, "approve-room", first)).toEqual({ outcome: "accepted" });
    await w.settled(first.replyId);
    // Attach connector via reload: pre-existing computer standing rule ends permanently as policy-changed.
    expect((await agent.host.reload({ version: 2, agents: [entry({ approvalPolicy: ask }, { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } })] }, "request")).outcome).toBe("applied");
    expect(w.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "policy-changed")).toBe(true);
    const rules = (await w.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w.schema}.workspace_standing_approvals`)).rows;
    expect(rules).toEqual([{ kind: "computer", reason: "policy-changed" }]);
    // Detach connector via reload: old standing rule must NOT revive.
    expect((await agent.host.reload({ version: 3, agents: [entry({ approvalPolicy: ask }, { profile: { tools: [workspaceFilesTool] } })] }, "request")).outcome).toBe("applied");
    w.ask("run after connector detached");
    const second = await w.cardAt(2, "fresh card after detach");
    expect([second.actionId !== first.actionId, runner.requests.length]).toEqual([true, 1]);
  });

  it("emits kind: computer on workspace-standing-withdrawn when a named approver is dropped (P3-3)", async () => {
    const runner = fakeRunner();
    const namedPolicy = { mode: "named_approvers", approverUserIds: [other.id], roomSaves: "ask", computer: "ask" };
    const w = await world({ approvalPolicy: namedPolicy }, { commands: runner.commands });
    const agent = await w.boot([run("echo named"), { text: "Named." }]);
    w.ask("run named");
    const card = await w.cardAt(1, "named command card");
    expect(await agent.click(other, "approve-room", card)).toEqual({ outcome: "accepted" });
    await w.settled(card.replyId);
    expect((await agent.host.reload({ version: 2, agents: [entry({ approvalPolicy: { ...namedPolicy, approverUserIds: [] } })] }, "request")).outcome).toBe("applied");
    expect(w.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "approver-dropped")).toBe(true);
  });

  it("retries failed reload-removal withdrawal and sweeps agents removed while down at startup (P3-A)", async () => {
    // (a) Failed withdrawAgentStanding on reload removal retries until Postgres withdraws rules and closes pending cards.
    let failWithdraw = false;
    const r1 = fakeRunner();
    const w1 = await world({ approvalPolicy: ask }, {
      commands: r1.commands, withdrawRetryMs: 30,
      wrapActions: (real) => ({ ...real, withdrawAgentStanding: (...args) => failWithdraw ? Promise.reject(new Error("synthetic-db-down")) : real.withdrawAgentStanding(...args) }),
    });
    const a1 = await w1.boot([run("echo one"), { text: "One." }, run("echo two")]);
    w1.ask("run one");
    const c1 = await w1.cardAt(1, "retry removal standing card");
    expect(await a1.click(asker, "approve-room", c1)).toEqual({ outcome: "accepted" });
    await w1.settled(c1.replyId);
    w1.ask("run two", undefined, undefined, "chan-listed", other);
    const c2 = await w1.cardAt(2, "retry removal pending card");
    failWithdraw = true;
    expect((await a1.host.reload({ version: 2, agents: [] }, "request")).outcome).toBe("applied");
    expect(w1.logs.some((line) => line["event"] === "workspace-commands-off-failed")).toBe(true);
    failWithdraw = false;
    await waitFor(() => w1.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "tool-changed")
      && w1.logs.some((line) => line["event"] === "workspace-approval-cancelled" && line["actionId"] === c2.actionId && line["reason"] === "commands-disabled"), "removal retry settled");
    expect(w1.updates.some((u) => u.messageId === c2.replyId && u.final === true)).toBe(true);
    const rules1 = (await w1.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w1.schema}.workspace_standing_approvals`)).rows;
    expect([rules1, (await commandRows(w1)).map((row) => row.outcome)]).toEqual([[{ kind: "computer", reason: "tool-changed" }], ["ok", "commands-disabled"]]);

    // (b) Agent removed from the registry while the engine is down: startup sweeps both standing rules and open cards.
    const r2 = fakeRunner();
    const w2 = await world({ approvalPolicy: ask }, { commands: r2.commands });
    const b1 = await w2.boot([
      run("echo stay"), { text: "Ran." },
      { toolCalls: [{ name: write, input: { path: "../_room/s.md", content: "hi" } }] }, { text: "Saved." },
      run("echo pending-cmd"),
      { toolCalls: [{ name: write, input: { path: "../_room/p.md", content: "hi" } }] },
    ]);
    w2.ask("run stay");
    const k1 = await w2.cardAt(1, "down-sweep computer standing");
    expect(await b1.click(asker, "approve-room", k1)).toEqual({ outcome: "accepted" });
    await w2.settled(k1.replyId);
    w2.ask("save room");
    const k2 = await w2.cardAt(2, "down-sweep file standing");
    expect(await b1.click(asker, "approve-room", k2)).toEqual({ outcome: "accepted" });
    await w2.settled(k2.replyId);
    w2.ask("pending cmd", undefined, undefined, "chan-listed", other);
    const k3 = await w2.cardAt(3, "down-sweep pending cmd");
    w2.ask("pending save", undefined, undefined, "chan-listed", other);
    const k4 = await w2.cardAt(4, "down-sweep pending file");
    await b1.stop();
    const b2 = await w2.boot([], undefined, parseRegistry({ agents: [] }));
    await b2.stop();
    const rules2 = (await w2.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w2.schema}.workspace_standing_approvals order by kind`)).rows;
    expect(rules2).toEqual([{ kind: "computer", reason: "tool-changed" }, { kind: "room-save", reason: "tool-changed" }]);
    expect(w2.logs.some((line) => line["event"] === "workspace-approval-cancelled" && line["actionId"] === k3.actionId && line["reason"] === "commands-disabled")).toBe(true);
    expect(w2.logs.some((line) => line["event"] === "workspace-approval-cancelled" && line["actionId"] === k4.actionId && line["reason"] === "files-disabled")).toBe(true);
    // Re-adding the agent later does not revive the swept computer standing rule.
    await w2.boot([run("echo revived")]);
    w2.ask("run after re-add");
    const fresh = await w2.cardAt(5, "fresh card after re-add");
    expect([fresh.actionId !== k1.actionId, r2.requests.length]).toEqual([true, 1]);
  });

  it("refuses standing clicks on pre-attach command cards, withdraws concurrent createStanding races, and holds/retries failed connectorFence (P3-B)", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory", "--rooms", "listed")).toMatchObject({ ok: true });
    const freshConnectors = (): TokenConnectors => {
      const agents: string[] = [];
      return { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    };
    const withConnector = entry({ approvalPolicy: ask }, { profile: { tools: [connectorToolId("catalog", "lookup"), workspaceFilesTool] } });
    const withoutConnector = entry({ approvalPolicy: ask }, { profile: { tools: [workspaceFilesTool] } });

    // (a) Pre-attach command card offered once-thread-room -> attach connector -> approve-room refused as approval-once-only, zero computer row.
    const w1 = await world({ approvalPolicy: ask }, { connectors: freshConnectors(), commands: fakeRunner().commands });
    const a1 = await w1.boot([run("echo pre-attach"), { text: "Ran." }]);
    w1.ask("run before attach");
    const pre = await w1.cardAt(1, "pre-attach command card");
    expect((await a1.host.reload({ version: 2, agents: [withConnector] }, "request")).outcome).toBe("applied");
    expect(await a1.click(asker, "approve-room", pre)).toEqual({ outcome: "refused", reason: "approval-once-only" });
    expect((await w1.pool.query(`select 1 from ${w1.schema}.workspace_standing_approvals`)).rows).toEqual([]);

    // (b) Concurrent attach between standingAllowed and createStanding commit -> post-create check withdraws the new computer rule as policy-changed.
    let attachBeforeInsert: (() => Promise<void>) | undefined;
    const w2 = await world({ approvalPolicy: ask }, {
      connectors: freshConnectors(), commands: fakeRunner().commands,
      wrapActions: (real) => ({
        ...real,
        createStanding: async (...args) => {
          if (attachBeforeInsert !== undefined) { const fn = attachBeforeInsert; attachBeforeInsert = undefined; await fn(); }
          return real.createStanding(...args);
        },
      }),
    });
    const a2 = await w2.boot([run("echo race"), { text: "Raced." }]);
    w2.ask("run race");
    const raceCard = await w2.cardAt(1, "race command card");
    attachBeforeInsert = async () => { expect((await a2.host.reload({ version: 2, agents: [withConnector] }, "request")).outcome).toBe("applied"); };
    expect(await a2.click(asker, "approve-room", raceCard)).toEqual({ outcome: "accepted" });
    await w2.settled(raceCard.replyId);
    expect(w2.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "policy-changed")).toBe(true);
    expect((await w2.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w2.schema}.workspace_standing_approvals`)).rows).toEqual([{ kind: "computer", reason: "policy-changed" }]);

    // (c) Failed connectorFence holds standing waivers even across detach and retries until Postgres records the withdrawal.
    let failFence = false;
    const r3 = fakeRunner();
    const w3 = await world({ approvalPolicy: ask }, {
      connectors: freshConnectors(), commands: r3.commands, withdrawRetryMs: 30,
      wrapActions: (real) => ({ ...real, withdrawAgentStanding: (...args) => failFence ? Promise.reject(new Error("synthetic-fence-down")) : real.withdrawAgentStanding(...args) }),
    });
    const a3 = await w3.boot([run("echo first"), { text: "First." }, run("echo held")]);
    w3.ask("run first");
    const first = await w3.cardAt(1, "fence-retry standing card");
    expect(await a3.click(asker, "approve-room", first)).toEqual({ outcome: "accepted" });
    await w3.settled(first.replyId);
    failFence = true;
    expect((await a3.host.reload({ version: 2, agents: [withConnector] }, "request")).outcome).toBe("applied");
    expect(w3.logs.some((line) => line["event"] === "workspace-standing-withdraw-failed")).toBe(true);
    expect((await a3.host.reload({ version: 3, agents: [withoutConnector] }, "request")).outcome).toBe("applied");
    w3.ask("run while fence held");
    const heldCard = await w3.cardAt(2, "card shown while connectorFence hold active");
    expect([heldCard.actionId !== first.actionId, r3.requests.length]).toEqual([true, 1]);
    failFence = false;
    await waitFor(() => w3.logs.some((line) => line["event"] === "workspace-standing-withdrawn" && line["kind"] === "computer" && line["reason"] === "policy-changed"), "connectorFence retry landed");
    expect((await w3.pool.query<{ kind: string; reason: string | null }>(`select kind, withdrawn_reason as reason from ${w3.schema}.workspace_standing_approvals`)).rows).toEqual([{ kind: "computer", reason: "policy-changed" }]);
  });
});

describe.skipIf(url === undefined)("commands on the shared files volume (pvc, ADR 0080)", () => {
  const command = "mastra_workspace_execute_command";
  const run: Step = { toolCalls: [{ name: command, input: { command: "ls" } }] };
  const readNotes: Step = { toolCalls: [{ name: read, input: { path: "notes.txt" } }] };
  const clean: ExecResult = { exitCode: 0, timedOut: false, stdout: "", stderr: "", truncated: false, durationMs: 5 };
  const output = "synthetic-volume-output";

  /**
   * An engine whose runner shares its files volume. The box (when it claims) takes the run's start claim and writes
   * its output, a hostile link and the thread's notes; then the runner answers as told. Settle answers as told.
   */
  async function volumeWorld(steps: Step[], hold?: (call: number) => Promise<void> | undefined, host?: Record<string, unknown>) {
    let root = "";
    const box = { claims: true, answer: ((): Promise<ExecResult> => Promise.resolve(clean)) as (signal: AbortSignal | undefined) => Promise<ExecResult>, settled: "pending" as Settled["state"], settles: 0, runIds: [] as string[], notes: "" };
    const outside = mkdtempSync(join(tmpdir(), "workspace-outside-"));
    cleanups.push(() => { rmSync(outside, { recursive: true, force: true }); return Promise.resolve(); });
    const client: RpcClient = {
      exec: () => Promise.reject(new Error("unused")),
      render: () => Promise.reject(new Error("unused")),
      run: (request, signal) => {
        const dir = join(root, "_runs", request.runId);
        box.runIds.push(request.runId);
        if (box.claims) {
          writeFileSync(join(dir, "claim", "started"), "", { mode: 0o600 });
          writeFileSync(join(dir, "out", "stdout"), `${output}\n`);
          const thread = threadDir(root, agentId, request.conversation.roomId, request.conversation.threadId);
          writeFileSync(join(thread, "notes.txt"), box.notes);
          symlinkSync(outside, join(thread, `escape-${request.runId}`));
        }
        return box.answer(signal);
      },
      settle: () => { box.settles += 1; return Promise.resolve({ state: box.settled, unconfirmed: box.settled === "stopped" ? 0 : 1 }); },
      doctor: () => Promise.reject(new Error("unused")),
      health: () => Promise.resolve(true),
      revoke: () => Promise.reject(new Error("unused")),
    };
    const custodyLogs: Record<string, unknown>[] = [];
    const custody = new RunCustody(client, { maxBytes: 1024 * 1024, maxInodes: 10_000 }, (line) => { custodyLogs.push(line); });
    const commands: CommandParts = { settings: { target: "unix:/run/synthetic/rpc.sock", keys: { requestKey: "q".repeat(64), responseKey: "s".repeat(64) }, timeoutSeconds: 30, maxOutputBytes: 65_536, ioMode: "pvc", internet: { mode: "none", revision: "0".repeat(64) } }, client, custody };
    const w = await world({ approvalPolicy: { mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "allow" } }, { commands, ...(host === undefined ? {} : { host }) });
    root = w.root;
    mkdirSync(join(root, "_runs"), { mode: 0o700 });
    const agent = await w.boot(steps, hold);
    const roomRoot = roomRootDir(root, agentId, "chan-listed");
    const runDir = (runId: string | undefined) => (readdirSync(join(root, "_runs", runId ?? ""), { recursive: true }) as string[]).sort();
    const lastSent = () => JSON.stringify(agent.prompts.at(-1));
    return { w, agent, box, custody, custodyLogs, roomRoot, runDir, lastSent, outside };
  }
  const whole = ["claim", "claim/started", "cmd.sh", "out", "out/stderr", "out/stdout", "room"];
  const tombstone = ["claim", "claim/started"];

  // Regression: an answer the engine cannot trust must never let a room be read or cleaned while a box that claimed its
  // run may still write there (Rev 8 res. 2 item 4).
  it("ends each command by who claimed its run and whether the runner signed its answer", async () => {
    const answers: [string, () => Promise<ExecResult>][] = [
      ["verified clean", () => Promise.resolve(clean)],
      ["verified runner-failed", () => Promise.reject(new RunnerError("runner-failed", true))],
      ["verified cleanup-unconfirmed", () => Promise.reject(new RunnerError("cleanup-unconfirmed", true))],
      ["unverified oversize", () => Promise.reject(new RunnerError("runner-failed"))],
      ["unverified reset", () => Promise.reject(new RunnerError("transport"))],
      ["abort", () => Promise.reject(new RunnerError("timeout"))],
    ];
    const cases = [false, true].flatMap((claims) => answers.map(([name, answer]) => ({ name: `${claims ? "claimed" : "fenced"} / ${name}`, claims, answer })));
    const v = await volumeWorld(cases.flatMap((): Step[] => [run, { text: "Done." }]));
    const lines: [string, string][] = [
      ["output", output], ["not started", notStartedLine], ["runner-failed", runnerLine(new RunnerError("runner-failed"))],
      ["cleanup-unconfirmed", runnerLine(new RunnerError("cleanup-unconfirmed"))], ["may have run", mayHaveRunLine], ["paused", stopUnconfirmedLine],
    ];
    const seen: [string, string | undefined, boolean, string[]][] = [];
    for (const [index, one] of cases.entries()) {
      v.box.claims = one.claims;
      v.box.answer = one.answer;
      v.w.ask(`case ${String(index)}`);
      await waitFor(() => v.w.answered() === index + 1, one.name);
      const sent = v.lastSent();
      const paused = isQuarantined(v.roomRoot);
      seen.push([one.name, lines.find(([, text]) => sent.includes(text))?.[0], paused, v.runDir(v.box.runIds.at(-1))]);
      if (paused) {
        v.box.settled = "stopped";
        expect(await v.custody.reconcile()).toBe(0);
        v.box.settled = "pending";
      }
    }
    expect(seen).toEqual([
      ["fenced / verified clean", "not started", false, tombstone],
      ["fenced / verified runner-failed", "runner-failed", false, tombstone],
      ["fenced / verified cleanup-unconfirmed", "cleanup-unconfirmed", false, tombstone],
      ["fenced / unverified oversize", "not started", false, tombstone],
      ["fenced / unverified reset", "not started", false, tombstone],
      ["fenced / abort", "not started", false, tombstone],
      ["claimed / verified clean", "output", false, tombstone],
      ["claimed / verified runner-failed", "may have run", false, tombstone],
      ["claimed / verified cleanup-unconfirmed", "paused", true, whole],
      ["claimed / unverified oversize", "paused", true, whole],
      ["claimed / unverified reset", "paused", true, whole],
      ["claimed / abort", "paused", true, whole],
    ]);
  });

  // Regression: a paused room's files must stay exactly as the box left them, unread and uncleaned, until the runner
  // confirms the box gone; then they are cleaned once and readable again (Rev 7 res. 4 items 4 and 11).
  it("keeps a paused room untouched and unreadable until settle answers stopped, then cleans it once", async () => {
    const reasons: [string, RunnerError][] = [["cleanup-unconfirmed", new RunnerError("cleanup-unconfirmed", true)], ["transport", new RunnerError("transport")], ["timeout", new RunnerError("timeout")]];
    const v = await volumeWorld(reasons.flatMap((): Step[] => [run, { text: "Ran." }, readNotes, { text: "Read." }, readNotes, { text: "Read again." }]));
    for (const [index, [reason, error]] of reasons.entries()) {
      v.box.answer = () => Promise.reject(error);
      v.box.notes = `synthetic notes for ${reason}`;
      const asked = v.w.ask(`run ${reason}`);
      await waitFor(() => v.w.answered() === index * 3 + 1, `${reason}: the paused command`);
      const runId = v.box.runIds.at(-1) ?? "";
      const escape = join(asked.dir, `escape-${runId}`);
      expect([isQuarantined(v.roomRoot), lstatSync(escape).isSymbolicLink(), v.runDir(runId)]).toEqual([true, true, whole]);
      v.w.ask("read it", asked.threadId);
      await waitFor(() => v.w.answered() === index * 3 + 2, `${reason}: the refused read`);
      expect([v.lastSent().includes(pausedLine), v.lastSent().includes(v.box.notes)]).toEqual([true, false]);
      const settles = v.box.settles;
      expect(await v.custody.reconcile()).toBe(1);
      expect([isQuarantined(v.roomRoot), lstatSync(escape).isSymbolicLink(), v.runDir(runId), v.box.settles]).toEqual([true, true, whole, settles + 1]);
      v.box.settled = "stopped";
      expect(await v.custody.reconcile()).toBe(0);
      v.box.settled = "pending";
      expect([isQuarantined(v.roomRoot), lstatSync(escape, { throwIfNoEntry: false }), v.runDir(runId)]).toEqual([false, undefined, tombstone]);
      v.w.ask("read it again", asked.threadId);
      await waitFor(() => v.w.answered() === index * 3 + 3, `${reason}: the read after settle`);
      expect(v.lastSent().includes(v.box.notes)).toBe(true);
    }
    expect(v.custodyLogs.filter((line) => line["event"] === "workspace-command-sanitized").map((line) => line["removed"])).toEqual([1, 1, 1]);
    expect(v.custodyLogs.filter((line) => line["event"] === "workspace-command-reconciled")).toHaveLength(3);
  });

  // Regression: a write, a pull or an approved delete in a turn already under way that passed its pause check while a
  // command held the room's lock ran as soon as that command let go, into a room the command had just paused (Rev 7
  // res. 4 item 4).
  it("refuses a write, a pull and an approved delete queued behind a command that pauses the room, until the run is settled", async () => {
    const del = "mastra_workspace_delete";
    const steps: Step[] = [{ toolCalls: [{ name: del, input: { path: "keep.md" } }] }];
    // The writer and the puller start first and wait at their model call: a turn takes the room's lock as it starts,
    // so they must be under way before the command holds it. The delete waits on its card, which is approved once
    // while the command holds the room: the resumed turn then waits for the same lock, at its start.
    let held = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const v = await volumeWorld(steps, (call) => { if (call < 2 || call > 3) return undefined; held += 1; return gate; }, { maxInFlightPerAgent: 4 });
    // A delete always asks (no standing approval covers it): its card is drawn now, while the room is open.
    const deleter = v.w.ask("remove the kept note");
    mkdirSync(deleter.dir, { recursive: true });
    writeFileSync(join(deleter.dir, "keep.md"), "Synthetic note to keep.");
    const card = await v.w.cardAt(1, "the delete's card");
    const before = v.w.answered();
    const known = (await v.w.rows()).length;
    let answer!: (result: Promise<ExecResult>) => void;
    v.box.answer = () => new Promise((resolve) => { answer = resolve; });
    // The writer and the puller are another person, since one person may have only two questions running at once: the
    // asker has the command and the resumed delete.
    const writer = v.w.ask("save a note", undefined, undefined, "chan-listed", other);
    await until(() => held === 1, "the writer's turn under way");
    const puller = v.w.ask("keep this file", undefined, { name: "queued.md", type: "text/plain", bytes: Buffer.from("Synthetic queued pull.\n") }, "chan-listed", other);
    // The puller's question carries a file, so a live turn first waits up to 2 s for the asker's follow-on uploads.
    await until(() => held === 2, "the puller's turn under way", 5000);
    // In the order the model is called: the command's turn first, then the two held turns as the gate opens; the four
    // texts end the command's, the writer's, the puller's and the approved delete's turns.
    steps.push(run, { toolCalls: [{ name: write, input: { path: "queued.txt", content: "synthetic queued write" } }] },
      { toolCalls: [{ name: pull, input: { messageId: puller.messageId, fileId: puller.fileId, path: "queued.md" } }] }, { text: "One." }, { text: "Two." }, { text: "Three." }, { text: "Four." });
    v.w.ask("run it");
    await until(() => v.box.runIds.length === 1, "the command holding the room's lock");
    gates.entered.length = 0;
    const clicked = v.agent.click(asker, "approve", card);
    open();
    // The barrier: the write and the pull have passed their first pause check and the resumed delete's turn has
    // started; all three wait for the room's lock the command holds.
    await until(() => gates.entered.filter((one) => one === v.roomRoot).length === 3, "three calls waiting on the room's lock");
    answer(Promise.reject(new RunnerError("transport")));
    expect(await clicked).toEqual({ outcome: "accepted" });
    await v.w.settled(card.replyId);
    await waitFor(() => v.w.answered() === before + 4, "all four turns");
    expect([isQuarantined(v.roomRoot), existsSync(join(writer.dir, "queued.txt")), existsSync(join(puller.dir, "queued.md")), existsSync(join(deleter.dir, "keep.md"))]).toEqual([true, false, false, true]);
    // Rows added since the card was drawn; the card's own row is the one before them.
    expect((await v.w.rows()).slice(known).filter((row) => row.tool_name !== command).map((row) => [row.tool_name, row.outcome]).sort()).toEqual([[write, "unavailable"], [pull, "unavailable"], [del, "unavailable"]].sort());

    // Settled: the same write and delete land.
    v.box.settled = "stopped";
    expect(await v.custody.reconcile()).toBe(0);
    steps.push({ toolCalls: [{ name: write, input: { path: "queued.txt", content: "synthetic queued write" } }] }, { text: "Saved." }, { toolCalls: [{ name: del, input: { path: "keep.md" } }] }, { text: "Removed." });
    v.w.ask("save it now", writer.threadId, undefined, "chan-listed", other);
    await waitFor(() => v.w.answered() === before + 5, "the write after settle");
    v.w.ask("remove it now", deleter.threadId);
    const again = await v.w.cardAt(2, "the delete's card after settle");
    expect(await v.agent.click(asker, "approve", again)).toEqual({ outcome: "accepted" });
    await v.w.settled(again.replyId);
    expect([readFileSync(join(writer.dir, "queued.txt"), "utf8"), existsSync(join(deleter.dir, "keep.md"))]).toEqual(["synthetic queued write", false]);
  });

  // Regression: a listing, a stat or a delete's card that passed the pause check while the room was open, then walked
  // its path while a command paused the room, went on to read the paused room (docs/security.md, "Paused rooms").
  it("refuses a listing and a stat, and draws no card, when the room pauses while they walk their path", async () => {
    const del = "mastra_workspace_delete";
    const v = await volumeWorld([
      { toolCalls: [{ name: "mastra_workspace_list_files", input: { path: "walked" } }] }, { text: "Listed." },
      { toolCalls: [{ name: "mastra_workspace_file_stat", input: { path: "walked/inside.txt" } }] }, { text: "Looked." },
      { toolCalls: [{ name: del, input: { path: "walked/inside.txt" } }] }, { text: "Asked." },
    ]);
    let threadId: string | undefined;
    const outcomes: [string, boolean, boolean][] = [];
    const cases: [string, string][] = [["list", `${sep}walked`], ["stat", `${sep}inside.txt`], ["delete card", `${sep}inside.txt`]];
    for (const [index, [tool, suffix]] of cases.entries()) {
      let open!: () => void;
      const walk = { suffix, reached: 0, open: new Promise<void>((resolve) => { open = resolve; }) };
      gates.walk = walk;
      const asked = v.w.ask(`look ${String(index)}`, threadId);
      threadId = asked.threadId;
      await until(() => walk.reached === 1, `${tool}: held in its path walk`);
      mkdirSync(join(asked.dir, "walked"), { recursive: true });
      writeFileSync(join(asked.dir, "walked", "inside.txt"), "Synthetic walked file.");
      holdRoom(v.roomRoot, "synthetic-walk", true);
      open();
      const closed = () => v.w.updates.some((update) => update.msg === pausedLine);
      await waitFor(() => v.w.answered() === index + 1 || v.w.cards() > 0 || closed(), `${tool}: done`);
      // Refused: the model read the paused line (a listing or a stat), or the turn closed on it with no card drawn.
      outcomes.push([tool, tool === "delete card" ? closed() : v.lastSent().includes(pausedLine), v.w.cards() > 0]);
      holdRoom(v.roomRoot, "synthetic-walk", false);
    }
    expect(outcomes).toEqual([["list", true, false], ["stat", true, false], ["delete card", true, false]]);
    expect((await v.w.rows()).map((row) => [row.tool_name, row.outcome])).toEqual([["mastra_workspace_list_files", "unavailable"], ["mastra_workspace_file_stat", "unavailable"]]);
  });

  it("on shutdown aborts the run in flight and settles it within one budget, else leaves it for the next start", async () => {
    const v = await volumeWorld([run, { text: "Stopped." }, run, { text: "Stopped again." }]);
    v.box.answer = (signal) => new Promise((_resolve, reject) => { signal?.addEventListener("abort", () => { reject(new RunnerError("timeout")); }); });
    v.box.settled = "stopped";
    v.w.ask("run until stopped");
    await until(() => v.box.runIds.length === 1, "the first run sent");
    expect([await v.custody.shutdown(5000), isQuarantined(v.roomRoot), v.box.settles]).toEqual([0, false, 1]);

    // A runner that never confirms: the one budget runs out and the run waits for the next start's fence.
    const next = await volumeWorld([run, { text: "Stopped." }]);
    next.box.answer = v.box.answer;
    next.w.ask("run until stopped");
    await until(() => next.box.runIds.length === 1, "the second run sent");
    const started = Date.now();
    expect([await next.custody.shutdown(1500), isQuarantined(next.roomRoot)]).toEqual([1, true]);
    expect(Date.now() - started).toBeLessThan(3000);
    expect([next.box.settles > 0, next.runDir(next.box.runIds[0])]).toEqual([true, whole]);
    holdRoom(next.roomRoot, next.box.runIds[0] ?? "", false);
  });
});
