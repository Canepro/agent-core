import * as crypto from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileFunction } from "node:vm";
import * as AppModule from "@rocket.chat/apps-engine/definition/App";
import * as AccessorsModule from "@rocket.chat/apps-engine/definition/accessors";
import * as ApiModule from "@rocket.chat/apps-engine/definition/api";
import * as AssociationsModule from "@rocket.chat/apps-engine/definition/metadata/RocketChatAssociations";
import * as SettingsModule from "@rocket.chat/apps-engine/definition/settings";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { adminClient } from "../../service/admin-client/client.ts";
import { connectorCatalogue, connectorChoice } from "../../service/admin-client/connector-catalogue.ts";
import * as wire from "../../service/token-agent/wire.ts";
import { plan as createAgent } from "../cli/commands/agents-create.ts";
import { plan as changeAgent } from "../cli/commands/agents-set.ts";
import { run as listAgents } from "../cli/commands/agents-list.ts";
import { run as showAgent } from "../cli/commands/agents-show.ts";
import { render, unexpected } from "../cli/output.ts";
import { adminAgents } from "../../service/admin/agent-documents.ts";
import { agentTokens } from "../../service/admin/agent-token.ts";
import { adminCoordinator } from "../../service/admin/coordinator.ts";
import { createAdminApp, listenAdmin } from "../../service/admin/http.ts";
import { adminKeys } from "../../service/admin/secrets.ts";
import { type AdminStore, mintToken, postgresAdminStore } from "../../service/admin/store.ts";
import { type TokenCache, tokenCache } from "../../service/admin/tokens.ts";
import { loadConfig } from "../../service/config.ts";
import { singleRouteCatalogue } from "../../service/model-catalogue.ts";
import { adminAppKey, bearerDigest } from "../../service/consumers/admin-token.ts";
import { relaySigner, relayVerifier } from "../../service/consumers/rocketchat-token.ts";
import { reveal } from "../../service/secrets/reveal.ts";
import { seal } from "../../service/secrets/types.ts";
import { signedHeaders, verify } from "../../service/signing.ts";
import { MAX_RECORD_BYTES } from "../../service/seats/record.ts";
import { entryCheckIngress, relayIngress, relayVersions } from "../../service/token-agent/ingress.ts";
import { skillsSource } from "../../service/test/skills-source.ts";
import { fakeRocketChat, tokenTestTeam } from "../../service/test/token-agent.ts";
import { agentIds } from "../../service/token-agent/agent-ids.ts";
import { agentState } from "../../service/token-agent/agent-state.ts";
import { type HostEntry, parseRegistry } from "../../service/token-agent/model.ts";
import { readyDoctor } from "../../service/test/internet-offer.ts";
import { agentOffer } from "../../service/token-agent/page-report.ts";
import { postgresPlaceStore } from "../../service/token-agent/place-store.ts";
import { placeAdmission } from "../../service/token-agent/places.ts";
import type { Presence } from "../../service/token-agent/presence.ts";
import { relayNotifier } from "../../service/token-agent/relay-notify.ts";
import { relayRoutes } from "../../service/token-agent/relay-routes.ts";
import type { InternetCeiling } from "../../service/workspace/config.ts";
import { packageTokenApp } from "./package.ts";

// The relay app as Rocket.Chat loads it: read back from its zip and evaluated
// as one CommonJS module whose require reaches only the Apps-Engine and
// node:crypto. Each test drives the slash command or a click with fake
// accessors and reads what was forwarded and which private notices were sent.
// The modify accessor offers only the notifier and the updater: anything
// else, such as the message creator, throws, so a public post cannot pass
// unnoticed. The manifest asks for message.write because Apps-Engine gates
// notifyUser and the updater's finish on it, and message.read because the
// updater loads the message through it; the last test keeps every posting
// call and every room or message read out of the source.

const secret = "synthetic-synthetic-synthetic-synthetic";
const allowed: Record<string, unknown> = { "@rocket.chat/apps-engine/definition/App": AppModule, "@rocket.chat/apps-engine/definition/accessors": AccessorsModule, "@rocket.chat/apps-engine/definition/api": ApiModule, "@rocket.chat/apps-engine/definition/settings": SettingsModule,
  "@rocket.chat/apps-engine/definition/metadata/RocketChatAssociations": AssociationsModule, "node:crypto": crypto };

function readStoredZipEntry(archive: Buffer, entryName: string): Buffer | undefined {
  for (let offset = 0; offset + 30 <= archive.length && archive.readUInt32LE(offset) === 0x04034b50;) {
    const size = archive.readUInt32LE(offset + 18), nameLength = archive.readUInt16LE(offset + 26);
    const start = offset + 30 + nameLength + archive.readUInt16LE(offset + 28);
    if (start + size > archive.length) return undefined;
    if (archive.subarray(offset + 30, offset + 30 + nameLength).toString("utf8") === entryName) return archive.readUInt16LE(offset + 8) === 0 ? archive.subarray(start, start + size) : undefined;
    offset = start + size;
  }
  return undefined;
}

/** `taken` names a command another app already owns: Rocket.Chat refuses it as Apps-Engine does. */
async function loaded(options: { command?: string; shortcuts?: readonly string[]; taken?: string } = {}) {
  const { taken, ...packaging } = options;
  const built = packageTokenApp(packaging);
  const entry = (name: string) => readStoredZipEntry(built.zip, name);
  const manifest = JSON.parse(entry("app.json")?.toString("utf8") ?? "{}") as Record<string, unknown>;
  const module = { exports: {} as Record<string, new (...args: unknown[]) => unknown> };
  const source = entry(String(manifest["classFile"]).replace(/\.ts$/, ".js"))?.toString("utf8") ?? "";
  const sandboxRequire = (id: string): unknown => {
    if (id in allowed) return allowed[id];
    throw new Error(`Module ${id} is not allowed`);
  };
  (compileFunction(source, ["module", "exports", "require"]) as (...args: unknown[]) => void)(module, module.exports, sandboxRequire);
  const AppClass = Object.values(module.exports)[0];
  if (AppClass === undefined) throw new Error("the bundle exports no app class");
  const logs: unknown[][] = [], warnings: unknown[][] = [];
  const quiet = (...items: unknown[]) => { logs.push(items); };
  const app = new AppClass(manifest, { debug: quiet, info: quiet, warn: (...items: unknown[]) => { warnings.push(items); }, error: quiet }, {}) as {
    extendConfiguration(configuration: unknown): Promise<void>;
    executeViewSubmitHandler(...args: unknown[]): Promise<unknown>;
    executeBlockActionHandler(...args: unknown[]): Promise<unknown>;
  };
  const settings: { id: string; type: string }[] = [];
  const commands: { command: string; executor(...args: unknown[]): Promise<void> }[] = [];
  const apis: { visibility: number; security: number; endpoints: Endpoint[] }[] = [];
  const order: string[] = [];
  await app.extendConfiguration({
    settings: { provideSetting: (setting: { id: string; type: string }) => { settings.push(setting); return Promise.resolve(); } },
    slashCommands: { provideSlashCommand: (command: (typeof commands)[number]) => {
      order.push(`command:${command.command}`);
      if (command.command === taken) return Promise.reject(new Error(`The command "${taken}" has already been touched by another App.`));
      commands.push(command);
      return Promise.resolve();
    } },
    api: { provideApi: (api: (typeof apis)[number]) => { order.push(...api.endpoints.map((endpoint) => `api:${endpoint.path}`)); apis.push(api); return Promise.resolve(); } },
  });
  return { built, entry, manifest, app, settings, commands, apis, order, warnings, logs };
}

interface Endpoint { path: string; post(request: { headers: Record<string, string>; content: unknown }, endpoint: unknown, read: unknown, modify: unknown, http?: unknown): Promise<{ status: number; content?: Record<string, unknown> }> }

/** Flushes pending promise continuations without any wall-clock sleep. */
async function drainMicrotasks(): Promise<void> {
  for (let i = 0; i < 32; i += 1) await Promise.resolve();
}

/** The account shapes Rocket.Chat gives a message's sender: an Agents page bot, a REST-made token bot, a person, an app. */
const shapes = { pageBot: { type: "bot", roles: ["bot"] }, restBot: { type: "user", roles: ["bot"] }, person: { type: "user", roles: ["user"] }, admin: { type: "user", roles: ["admin"] }, noRoles: { type: "user" }, app: { type: "app", roles: ["app"] } };

/** A stored message as the updater's builder shows it, and every call the relay made on it; its author is a page bot unless `author` says otherwise. */
function stored(message: { id: string; sender: string; author?: { type?: string; roles?: string[] }; room: string; threadId?: string; blocks?: Record<string, unknown>[]; onFinish?: (text: string) => Promise<void> | void }) {
  const calls: string[] = [];
  const committed: string[] = [];
  const state = { text: "Thinking", blocks: message.blocks ?? [], parseUrls: true as boolean };
  const builder = new Proxy({}, { get: (_, name) => {
    const method = String(name);
    // Not a thenable: the updater's promise resolves to the builder itself.
    if (method === "then") return undefined;
    if (method === "getSender") return () => ({ id: message.sender, ...(message.author ?? shapes.pageBot) });
    if (method === "getRoom") return () => ({ id: message.room });
    if (method === "getThreadId") return () => message.threadId;
    if (method === "getBlocks") return () => state.blocks;
    if (method === "setText") return (text: string) => { calls.push(method); state.text = text; return builder; };
    if (method === "setBlocks") return (blocks: Record<string, unknown>[]) => { calls.push(method); state.blocks = blocks; return builder; };
    if (method === "setParseUrls") return (value: boolean) => { calls.push(method); state.parseUrls = value; return builder; };
    throw new Error(`the relay touched builder.${method}`);
  } });
  const updater = {
    message: (id: string, editor: { id: string }) => { calls.push(`message:${editor.id}`); return id === message.id ? Promise.resolve(builder) : Promise.reject(new Error("no such message")); },
    finish: async () => {
      calls.push("finish");
      const text = state.text;
      await message.onFinish?.(text);
      committed.push(text);
    },
  };
  return { state, calls, committed, updater };
}

/** The accessors for one event: the engine's answer (or a network failure), and what reached it and the person. */
/** `routes` is the routes_json setting: `{}` by default, null for never set. */
/** `directory` is the workspace's users, rooms and each user's room ids, as the room hint reads them (notify.ts). */
function world(engine: { status: number; body: unknown } | "down", routes: string | null = "{}", message?: ReturnType<typeof stored>, directory: Directory = emptyDirectory) {
  const forwarded: { url: string; body: Record<string, unknown>; signed: boolean }[] = [];
  const notices: { to: string; room: string; text: string; sender: string }[] = [];
  const sentNotices: Record<string, unknown>[] = [];
  const values: Record<string, string> = { engine_url: "http://runner.invalid:8090", relay_secret: secret, ...(routes === null ? {} : { routes_json: routes }) };
  const read = {
    getEnvironmentReader: () => ({ getSettings: () => ({ getValueById: (id: string) => Promise.resolve(values[id]) }) }),
    getUserReader: () => ({
      getAppUser: () => Promise.resolve({ id: "relay-bot", username: "agent-core-relay.bot" }),
      getById: (id: string) => Promise.resolve(directory.users[id]),
      getUserRoomIds: (id: string) => Promise.resolve(directory.roomIds[id] ?? []),
    }),
    getRoomReader: () => ({ getById: (id: string) => Promise.resolve(directory.rooms[id]) }),
  };
  const http = {
    post: (url: string, options: { headers: Record<string, string>; content: string }) => {
      forwarded.push({ url, body: JSON.parse(options.content) as Record<string, unknown>, signed: verify(secret, options.headers["x-agent-core-signature"], options.headers["x-agent-core-timestamp"], options.content) });
      if (engine === "down") return Promise.reject(new Error("connect refused"));
      return Promise.resolve({ statusCode: engine.status, content: JSON.stringify(engine.body) });
    },
  };
  const notifier = { notifyUser: (user: { id: string }, message: { room: { id: string }; text: string; sender: { id: string } }) => { notices.push({ to: user.id, room: message.room.id, text: message.text, sender: message.sender.id }); sentNotices.push(message); return Promise.resolve(); } };
  const modify = new Proxy({}, { get: (_, name) => {
    if (name === "getNotifier") return () => notifier;
    if (name === "getUpdater" && message !== undefined) return () => message.updater;
    throw new Error(`the relay touched modify.${String(name)}`);
  } });
  return { read, http, modify, forwarded, notices, sentNotices, values };
}

interface Directory { users: Record<string, Record<string, unknown>>; rooms: Record<string, Record<string, unknown>>; roomIds: Record<string, string[]> }
const emptyDirectory: Directory = { users: {}, rooms: {}, roomIds: {} };

const asker = { id: "user-asker-1", username: "support-verify-1" as unknown };
const slashContext = (words: string[], threadId?: string, room: { id: string; type: string } = { id: "chan-listed", type: "c" }, sender = asker) => ({
  getRoom: () => room, getSender: () => sender,
  getArguments: () => words, getThreadId: () => threadId,
});

describe("the token relay app", () => {
  it("packages as its own app with only the permissions it needs", async () => {
    const { built, entry, manifest, settings, commands } = await loaded();
    expect(manifest["id"]).toBe("658dc045-4f78-4f8b-b338-f0c9dcec9177");
    expect(manifest["name"]).toBe("Agent Core");
    expect(manifest["nameSlug"]).toBe("agent-core-relay");
    // room.read since 0.1.3: a room hint shows the names of the rooms an agent works in (notify.ts).
    // room.write since 0.7.0: /agent-admin adds or removes the agent's bot in rooms the acting user may manage.
    // user.write and persistence since 0.9.0: /agent-admin makes a new agent's bot account (ADR 0087).
    expect((manifest["permissions"] as { name: string }[]).map((permission) => permission.name).sort()).toEqual(["api", "message.read", "message.write", "networking", "persistence", "room.read", "room.write", "server-setting.read", "slashcommand", "ui.interact", "user.read", "user.write"]);
    expect(["app.json", "icon.png", "i18n/en.json", "TokenRelayApp.js"].map((name) => entry(name) !== undefined)).toEqual([true, true, true, true]);
    expect(entry("TokenRelayApp.js")?.toString("utf8")).toContain('"./notify": function (module, exports, require)');
    // 0.1.4 adds POST /asker-roles with no new permission: user.read already reads a user's roles. 0.1.5 adds the
    // approval card's button route, which ui.interact and networking already cover. 0.1.6 adds the status check and
    // the asker's federated flag, which slashcommand, networking and user.read already cover. 0.1.8 adds the sign-in
    // confirm page, GET and POST /oauth-callback, which api, networking and user.read already cover.
    expect(entry("TokenRelayApp.js")?.toString("utf8")).toContain('"./asker-roles": function (module, exports, require)');
    expect(built.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(commands.map((command) => command.command)).toEqual(["agent", "agent-admin"]);
    // 0.2.0 adds /agent-admin and its two optional settings, which slashcommand, ui.interact and networking cover.
    expect(manifest["version"]).toBe("0.9.0");
    // No list of bot users: the engine names its bot on each update, and routes_json is an optional override.
    expect(settings.map((setting) => [setting.id, setting.type, (setting as { required?: boolean }).required])).toEqual([["engine_url", "string", true], ["relay_secret", "password", true], ["routes_json", "string", false], ["admin_url", "string", false], ["admin_secret", "password", false], ["provisioning_user_id", "string", false], ["provisioning_token", "password", false]]);
  });

  it("sends /agent <name> to the engine as typed unless routes_json overrides it, signed, and tells only the asker when it is refused or the engine is down", async () => {
    const { commands, manifest } = await loaded();
    const run = async (engine: Parameters<typeof world>[0], words = ["buddy", "what", "is", "synthetic?"], threadId?: string, routes?: string | null) => {
      const w = world(engine, routes);
      await commands[0]?.executor(slashContext(words, threadId), w.read, w.modify, w.http, {});
      return w;
    };
    const accepted = await run({ status: 200, body: { outcome: "accepted" } }, ["Scout", "hello"], "thread-1");
    expect(accepted.forwarded).toEqual([{ url: "http://runner.invalid:8090/relay", signed: true, body: { kind: "slash", agentId: "scout", roomId: "chan-listed", threadId: "thread-1", userId: "user-asker-1", username: "support-verify-1", text: "hello", appVersion: manifest["version"], nonce: expect.any(String) as unknown } }]);
    expect(accepted.notices).toEqual([]);
    // No override set, empty or {}: the typed name, one leading @ dropped; an override names the agent instead.
    for (const [words, routes, agentId] of [[["@Scout.Bot", "hi"], null, "scout.bot"], [["scout", "hi"], "", "scout"], [["scout", "hi"], JSON.stringify({ scout: "stage3-scout" }), "stage3-scout"]] as const) {
      expect((await run({ status: 200, body: { outcome: "accepted" } }, [...words], undefined, routes)).forwarded.map((sent) => sent.body["agentId"])).toEqual([agentId]);
    }
    const refused = await run({ status: 200, body: { outcome: "refused", reason: "room-not-listed" } });
    expect(refused.notices).toEqual([{ to: "user-asker-1", room: "chan-listed", sender: "relay-bot", text: "This agent does not work in this room." }]);
    expect((await run({ status: 200, body: { outcome: "refused", reason: "asker-guest" } })).notices[0]?.text).toBe("You can't ask this agent.");
    expect((await run({ status: 503, body: { outcome: "unavailable", reason: "disabled" } })).notices[0]?.text).toMatch(/not available/);
    expect((await run("down")).notices[0]?.text).toMatch(/not available/);
    expect((await run({ status: 400, body: { outcome: "refused", reason: "unknown-agent" } })).notices[0]?.text).toMatch(/no agent by that name/);
    expect((await run({ status: 400, body: { outcome: "refused", reason: "ambiguous-agent" } })).notices[0]?.text).toBe("More than one agent matches that name. Ask it by @mention or exact id.");
    expect((await run({ status: 200, body: { outcome: "refused", reason: "spend-limit" } })).notices[0]?.text).toMatch(/usage limit for today/);
    expect((await run({ status: 200, body: { outcome: "refused", reason: "busy" } })).notices[0]?.text).toMatch(/busy/);
    // Nothing is forwarded without a name and a question, for a name no agent can have, or with overrides that are not a valid map.
    for (const [words, routes, text] of [[["buddy"], undefined, /question after/], [[], undefined, /no agent by that name/], [["no/such", "hi"], undefined, /no agent by that name/], [["buddy", "hi"], "not json", /not available/], [["buddy", "hi"], "[]", /not available/], [["buddy", "hi"], JSON.stringify({ buddy: "Not An Id" }), /not available/]] as const) {
      const refused = await run({ status: 200, body: { outcome: "accepted" } }, [...words], undefined, routes);
      expect([refused.forwarded, refused.notices.map((notice) => notice.text)]).toEqual([[], [expect.stringMatching(text)]]);
    }
  });

  it("keeps slash questions intact at the 16 KiB UTF-8 limit even when the relay version cannot fit", async () => {
    const { commands, manifest } = await loaded();
    const w = world("down");
    const relay = relayVersions(String(manifest["version"]), undefined);
    const accepted: string[] = [];
    const slash: Presence["slash"] = ({ text }) => { accepted.push(text); return Promise.resolve({ outcome: "accepted" }); };
    const door = relayIngress({
      verify: relayVerifier(seal(secret)), observeVersion: relay.observe, log: () => undefined,
      entries: () => [{ agent: { agentId: "docs" } } as HostEntry], presences: new Map([["docs", { slash } as Presence]]),
      vote: () => Promise.resolve({ outcome: "accepted", recorded: "new" }),
    });
    const send = async (text: string, status: number, bytes?: number) => {
      const posts: { content: string; status: number }[] = [];
      const post = async (url: string, { content, headers }: Parameters<typeof w.http.post>[1]) => {
        const response = await door(new Request(url, { method: "POST", body: content, headers }));
        posts.push({ content, status: response.status });
        return { statusCode: response.status, content: await response.text() };
      };
      await commands[0]?.executor(slashContext(["docs", text]), w.read, w.modify, { post }, {});
      expect(posts).toHaveLength(1);
      expect(posts[0]?.status).toBe(status);
      if (bytes !== undefined) expect(Buffer.byteLength(posts[0]?.content ?? "")).toBe(bytes);
      const body = JSON.parse(posts[0]?.content ?? "{}") as Record<string, unknown>;
      expect(body["text"]).toBe(text);
      return body;
    };
    const sample = await send("hello", 200);
    expect([sample["appVersion"], relay.health().relayVersion]).toEqual([manifest["version"], manifest["version"]]);
    const atLimit = (appVersion: unknown) => {
      const bytes = 16_384 - Buffer.byteLength(JSON.stringify({ ...sample, text: "", appVersion }));
      return "界".repeat(Math.floor(bytes / 3)) + "a".repeat(bytes % 3);
    };
    const full = atLimit(undefined);
    const versioned = atLimit(manifest["version"]);
    expect((await send(versioned, 200, 16_384))["appVersion"]).toBe(manifest["version"]);
    const prior = relay.health();
    expect(await send(full, 200, 16_384)).not.toHaveProperty("appVersion");
    expect(relay.health()).toEqual(prior);
    await send(full + "a", 413, 16_385);
    expect(relay.health()).toEqual(prior);
    expect(accepted).toEqual(["hello", versioned, full]);
  });

  it("retries once without the version when an older engine refuses the event shape", async () => {
    const { commands, manifest } = await loaded();
    const w = world({ status: 200, body: { outcome: "accepted" } });
    const post = async (...args: Parameters<typeof w.http.post>) => {
      const accepted = await w.http.post(...args);
      return w.forwarded.at(-1)?.body["appVersion"] === undefined ? accepted : { statusCode: 400, content: JSON.stringify({ error: "shape" }) };
    };
    await commands[0]?.executor(slashContext(["docs", "hello"]), w.read, w.modify, { post }, {});
    expect(w.forwarded.map(({ body, signed }) => [body["appVersion"], signed])).toEqual([[manifest["version"], true], [undefined, true]]);
    expect(w.forwarded[1]?.body["nonce"]).toBe(w.forwarded[0]?.body["nonce"]);
    expect(w.notices).toEqual([]);
  });

  it.each([
    ["A7", "personal-allow", "accepted", "registrationId", "Allowed. This agent can now use your sign-in for this connector."],
    ["A7", "personal-allow", "already-allowed", "registrationId", "This agent can already use your sign-in for this connector."],
    ["B3", "personal-share", "accepted", "shareId", ""],
    ["S4", "personal-disconnect", "accepted", "registrationId", "Disconnected for all agents."],
    ["S4", "personal-disconnect", "refused", "registrationId", 'Could not confirm the disconnect. Send "my connections" in a direct message to check.'],
  ])("%s signs %s for the actual clicker, rejects extra fields and handles %s", async (_, kind, outcome, field, text) => {
    const { app, manifest } = await loaded();
    const w = world({ status: 200, body: { outcome } });
    const registrationId = "58285631-5155-4ad8-b375-79b34e69a207";
    for (const value of [`alpha:${registrationId}:other`, `alpha:${registrationId}`]) {
      await app.executeBlockActionHandler({
        getInteractionData: () => ({ actionId: `token-agent-${kind}`, value, user: { id: "owner" }, room: { id: "dm" }, message: { id: "card" } }),
        getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
      }, w.read, w.http, {}, w.modify);
      await drainMicrotasks();
    }
    expect(w.forwarded.map(({ signed, body }) => ({ signed, body }))).toEqual([{ signed: true, body: { appVersion: manifest["version"], nonce: expect.any(String) as unknown,
      kind, userId: "owner", roomId: "dm", replyId: "card", [field]: registrationId, agentId: "alpha" } }]);
    expect(w.notices).toEqual(text ? [{ to: "owner", room: "dm", sender: "relay-bot", text }] : []);
  });

  it("forwards a Retry click to the agent its value names, and nothing else, answering the click at once", async () => {
    const { app } = await loaded();
    const click = async (actionId: string, engine: Parameters<typeof world>[0], value = "scout-token:reply-1") => {
      const w = world(engine);
      const context = {
        getInteractionData: () => ({ actionId, value, user: { id: "user-asker-1", username: "support-verify-1" }, room: { id: "chan-listed" } }),
        getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
      };
      const response = await app.executeBlockActionHandler(context, w.read, w.http, {}, w.modify);
      await drainMicrotasks();
      return { ...w, response };
    };
    const retried = await click("token-agent-retry", { status: 200, body: { outcome: "accepted" } });
    expect(retried.response).toEqual({ success: true });
    expect(retried.forwarded.map((sent) => [sent.signed, sent.body["kind"], sent.body["agentId"], sent.body["replyId"]])).toEqual([[true, "retry", "scout-token", "reply-1"]]);
    expect((await click("token-agent-retry", { status: 200, body: { outcome: "refused", reason: "not-requester" } })).notices.map((notice) => notice.text)).toEqual(["Only the person who asked can retry this answer."]);
    expect((await click("some-other-action", { status: 200, body: { outcome: "accepted" } })).forwarded).toEqual([]);
    // An agent the engine does not run is its refusal; a value that is not <agentId>:<replyId> is never forwarded.
    expect((await click("token-agent-retry", { status: 400, body: { outcome: "refused", reason: "unknown-agent" } }, "gamma-token:reply-1")).notices.map((notice) => notice.text)).toEqual([expect.stringMatching(/no agent by that name/)]);
    for (const [value, text] of [["reply-1", /can't be retried/], ["scout-token:bad id!", /can't be retried/]] as const) {
      const refused = await click("token-agent-retry", { status: 200, body: { outcome: "accepted" } }, value);
      expect([refused.forwarded, refused.notices.map((notice) => notice.text)]).toEqual([[], [expect.stringMatching(text)]]);
    }
  });

  it("packages under another slash command when asked, and what people read names it; a bad name is refused", async () => {
    const { entry, commands } = await loaded({ command: "agent-token" });
    expect(commands.map((command) => command.command)).toEqual(["agent-token", "agent-token-admin"]);
    expect(entry("i18n/en.json")?.toString("utf8")).toContain("after /agent-token to the agent's id");
    const w = world({ status: 400, body: { outcome: "refused", reason: "unknown-agent" } });
    await commands[0]?.executor(slashContext(["nobody", "hi"]), w.read, w.modify, w.http, {});
    expect(w.notices.map((notice) => notice.text)).toEqual(["There is no agent by that name here. Type /agent-token, the agent's name, then your question."]);
    for (const command of ["Agent", "1agent", "agent token", "a".repeat(33)]) expect(() => packageTokenApp({ command })).toThrow("token-app-command-invalid");
  });

  it("registers fixed shortcuts only when packaged with them: /qa and /support ask the agents of those names, or their overrides", async () => {
    const { commands, entry } = await loaded({ command: "agent-token", shortcuts: ["qa", "support"] });
    expect(commands.map((command) => command.command)).toEqual(["agent-token", "qa", "support", "agent-token-admin"]);
    expect(JSON.parse(entry("i18n/en.json")?.toString("utf8") ?? "{}")).toMatchObject({ shortcut_params: "question" });
    // The overrides, as the route sync makes them from two agents and their shortcuts.
    const synced = relayRoutes([
      { slashAlias: "buddy", agent: { agentId: "buddy-token", userId: "bot-buddy" } as never },
      { slashAlias: "scout", agent: { agentId: "scout-token", userId: "bot-scout" } as never },
    ], { qa: "buddy-token", support: "scout-token" });
    const ask = async (index: number, words: string[], engine: Parameters<typeof world>[0] = { status: 200, body: { outcome: "accepted" } }, routes = synced.routes_json) => {
      const w = world(engine, routes);
      await commands[index]?.executor(slashContext(words, "thread-9"), w.read, w.modify, w.http, {});
      return w;
    };
    const qa = await ask(1, ["how", "do", "I", "verify?"]);
    expect(qa.forwarded).toEqual([{ url: "http://runner.invalid:8090/relay", signed: true, body: { kind: "slash", agentId: "buddy-token", roomId: "chan-listed", threadId: "thread-9", userId: "user-asker-1", username: "support-verify-1", text: "how do I verify?", appVersion: expect.any(String) as unknown, nonce: expect.any(String) as unknown } }]);
    expect(qa.notices).toEqual([]);
    expect((await ask(2, ["scout", "please"])).forwarded.map((sent) => [sent.body["agentId"], sent.body["text"]])).toEqual([["scout-token", "scout please"]]);
    // The engine unreachable, or refusing: only the asker is told, privately, as for /agent-token.
    expect((await ask(1, ["anything?"], "down")).notices.map((notice) => [notice.to, notice.text])).toEqual([["user-asker-1", expect.stringMatching(/not available/)]]);
    expect((await ask(2, ["anything?"], { status: 200, body: { outcome: "refused", reason: "spend-limit" } })).notices[0]?.text).toMatch(/usage limit for today/);
    // With no overrides, /qa sends the name qa as typed, the same as /agent-token qa.
    expect((await ask(1, ["hello"], undefined, "{}")).forwarded.map((sent) => [sent.body["agentId"], sent.body["text"]])).toEqual([["qa", "hello"]]);
    const refused = await ask(1, [], { status: 200, body: { outcome: "accepted" } });
    expect([refused.forwarded, refused.notices.map((notice) => notice.text)]).toEqual([[], [expect.stringMatching(/question after/)]]);
    for (const shortcuts of [["QA"], ["agent"], ["agent-admin"], ["qa", "qa"], ["qa support"]]) expect(() => packageTokenApp({ shortcuts })).toThrow("token-app-shortcut-invalid");
  });

  it("still serves its routes and its other commands when another app already owns /agent, and says which command it skipped", async () => {
    const { commands, apis, order, warnings } = await loaded({ shortcuts: ["qa", "support"], taken: "agent" });
    expect(order).toEqual(["api:update", "api:notify", "api:asker-roles", "api:oauth-callback", "api:entry-check", "command:agent", "command:qa", "command:support", "command:agent-admin"]);
    expect(apis.flatMap((api) => api.endpoints.map((endpoint) => endpoint.path))).toEqual(["update", "notify", "asker-roles", "oauth-callback", "entry-check"]);
    expect(commands.map((command) => command.command)).toEqual(["qa", "support", "agent-admin"]);
    expect(warnings.length).toBe(1);
    const warned = JSON.stringify(warnings[0]);
    expect(warned).toContain("/agent");
    for (const absent of ["qa", "support", "already been touched", "another App", "Error"]) expect(warned).not.toContain(absent);
  });

  it("has no route to post a message: it only updates an agent's own answer, text and blocks only, and limits room reads and membership writes to their owners", () => {
    const dir = join(import.meta.dirname, "src");
    const files = readdirSync(dir).filter((name) => name.endsWith(".ts"));
    const source = files.map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
    // getCreator only makes an agent's bot account (bot-provisioning.ts, ADR 0087), never a message or room.
    expect(files.filter((name) => readFileSync(join(dir, name), "utf8").includes("getCreator"))).toEqual(["bot-provisioning.ts"]);
    expect(readFileSync(join(dir, "bot-provisioning.ts"), "utf8").match(/getCreator\(\)\.?\w*|creator\.\w+/g)).toEqual(["getCreator()", "creator.finish", "creator.startBotUser"]);
    for (const call of ["startMessage", "sendMessage", "getMessageBuilder", "impersonate", "getMessageReader", "getThreadReader", "setSender", "setRoom", "setThreadId", "deleteMessage", "deleteRoom", "deleteUsers", "getMessages"]) expect(source, call).not.toContain(call);
    expect(files.filter((name) => readFileSync(join(dir, name), "utf8").includes("getUpdater")).sort()).toEqual(["bot-provisioning.ts", "update.ts"]);
    // Room metadata is read only for hints (notify.ts) and /agent-admin membership sync (room-membership.ts); never room messages.
    expect(files.filter((name) => readFileSync(join(dir, name), "utf8").includes("getRoomReader")).sort()).toEqual(["notify.ts", "room-membership.ts"]);
    expect(files.filter((name) => readFileSync(join(dir, name), "utf8").includes("getDeleter")).sort()).toEqual(["room-membership.ts"]);
    expect(files.filter((name) => readFileSync(join(dir, name), "utf8").includes("getExtender")).sort()).toEqual(["room-membership.ts"]);
    expect([...new Set([...source.matchAll(/\.set[A-Z]\w*\(/g)].map((found) => found[0]))].sort()).toEqual([".setBlocks(", ".setParseUrls(", ".setText("]);
  });
});

describe("the relay's sign-in confirm page", () => {
  it("names the link's owner, escaped, in a page that refuses framing, spends nothing until Connect, sends only the owner's verified emails, and an unreadable account sends nothing", async () => {
    const { apis } = await loaded();
    interface Page { status: number; headers: Record<string, string>; content: string }
    const route = apis[0]?.endpoints.find((one) => one.path === "oauth-callback") as unknown as { get: (...args: unknown[]) => Promise<Page>; post: (...args: unknown[]) => Promise<Page> } | undefined;
    if (route === undefined) throw new Error("no oauth-callback endpoint");
    const users: Record<string, unknown> = { "user-a": { id: "user-a", username: "a", emails: [{ address: "a@example.invalid", verified: true }, { address: "old@example.invalid", verified: false }] },
      "user-none": { id: "user-none", username: "none", emails: [{ address: "none@example.invalid", verified: false }] }, "user-odd": { id: "user-odd", username: "odd", emails: "a@example.invalid" } };
    Object.defineProperty(users, "user-throws", { get: () => { throw new Error("directory-unavailable"); } });
    const w = world({ status: 200, body: {} }, "{}", undefined, { users, rooms: {}, roomIds: {} } as unknown as Directory);
    const answers: Record<string, unknown> = { "oauth-lookup": { outcome: "signin", userId: "user-a", username: "a", agentName: "<img src=x onerror=alert(1)>", connector: "zoho" }, "oauth-callback": { outcome: "connected", account: "a@example.invalid" } };
    const sent: Record<string, unknown>[] = [];
    const http = { post: (_url: string, options: { content: string }) => {
      const body = JSON.parse(options.content) as Record<string, unknown>;
      sent.push(body);
      return Promise.resolve({ statusCode: 200, content: JSON.stringify(answers[String(body["kind"])]) });
    } };
    const state = "s".repeat(43), iss = "https://accounts.example.invalid";
    const page = await route.get({ headers: {}, query: { state, code: "code-1", iss } }, {}, w.read, w.modify, http);
    expect(page.headers).toEqual({ "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    expect(page.content).toContain("Rocket.Chat user <span class=\"who\">@a</span>");
    expect(page.content).not.toContain("<img");
    expect(sent.map((body) => body["kind"])).toEqual(["oauth-lookup"]);
    const done = await route.post({ headers: {}, content: { state, code: "code-1", iss, decision: "connect" } }, {}, w.read, w.modify, http);
    expect(sent.at(-1)).toEqual({ kind: "oauth-callback", appVersion: expect.any(String) as unknown, nonce: expect.any(String) as unknown, state, decision: "connect", code: "code-1", iss, emails: ["a@example.invalid"] });
    expect([done.headers["x-frame-options"], done.content]).toEqual(["DENY", expect.stringContaining("Connected as a@example.invalid.") as unknown]);
    // An account read that proves no verified address sends an empty list, and the engine's refusal says what to do.
    answers["oauth-lookup"] = { outcome: "signin", userId: "user-none", username: "none", agentName: "Buddy", connector: "zoho" };
    answers["oauth-callback"] = { outcome: "refused", reason: "no-verified-email" };
    const none = await route.post({ headers: {}, content: { state, code: "code-1", decision: "connect" } }, {}, w.read, w.modify, http);
    expect([sent.at(-1)?.["emails"], none.content]).toEqual([[], expect.stringContaining("Verify an email address in your Rocket.Chat account") as unknown]);
    // A read that fails, finds no user or finds an unexpected shape proves nothing: the link is not spent.
    for (const userId of ["user-throws", "user-gone", "user-odd"]) {
      answers["oauth-lookup"] = { outcome: "signin", userId, username: "b", agentName: "Buddy", connector: "zoho" };
      const before = sent.length;
      const retry = await route.post({ headers: {}, content: { state, code: "code-1", decision: "connect" } }, {}, w.read, w.modify, http);
      expect([sent.slice(before).map((body) => body["kind"]), retry.status, retry.content]).toEqual([["oauth-lookup"], 503, expect.stringContaining("Try again") as unknown]);
    }
  });
});

describe("the relay's POST /entry-check", () => {
  const agentId = "dyn-abcd1234efgh";
  const record = { id: agentId, version: 1, instructions: "Answer briefly." };
  const editorRole = "editor".padStart(64, "0");
  const roles = Array.from({ length: 50 }, (_, i) => (String(i) + "editor").padStart(64, "0"));
  const engineId = "engine-1";
  const request = (editorId: string) => ({ kind: "page-entry-check", engineId, nonce: crypto.randomUUID(), editorId, manageAgentRoles: [editorRole], agentId, record });
  async function caller() {
    const { apis, warnings } = await loaded();
    const endpoint = apis[0]?.endpoints.find((one) => one.path === "entry-check");
    const w = world("down", "{}", undefined, { ...emptyDirectory, users: {
      editor: { id: "editor", type: "user", isEnabled: true, roles: [editorRole] },
      other: { id: "other", type: "user", isEnabled: true, roles: ["admin"] },
    } });
    const verdict = { outcome: "refused", reason: "connector-zone-mixed", advice: "Use separate agents." } as const;
    const check = vi.fn((id: string, _record: unknown, engine: string) => {
      if (engine !== engineId) return { outcome: "refused", reason: "engine-mismatch" } as const;
      if (id === "missing") return { outcome: "refused", reason: "unknown-agent" } as const;
      if (id === "down") throw new Error("unavailable");
      return id === "bound" ? { outcome: "ok" } as const : verdict;
    });
    const door = entryCheckIngress({ verify: relayVerifier(seal(secret)), check, log: () => undefined });
    const post = vi.fn(async (url: string, { content, headers }: { content: string; headers: Record<string, string> }) => {
      const response = await door(new Request(url, { method: "POST", body: content, headers }));
      return { statusCode: response.status, content: await response.text() };
    });
    const send = (content: ReturnType<typeof request>, key = secret) => endpoint?.post({ headers: signedHeaders(key, JSON.stringify(content)), content }, {}, w.read, w.modify, { post });
    return { send, check, post, verdict, warnings };
  }

  it("passes an editor's candidate through the signed engine door once and returns its advice intact", async () => {
    const { send, check, post, verdict } = await caller();
    const body = request("editor");
    expect(await send(body)).toMatchObject({ status: 200, content: verdict });
    expect((await send(body))?.status).toBe(409);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe("http://runner.invalid:8090/v1/entry-check");
    expect(JSON.parse(post.mock.calls[0]?.[1].content ?? "{}")).toEqual({ kind: "entry-check", engineId, nonce: expect.not.stringMatching(body.nonce) as unknown, agentId, record });
    expect(check).toHaveBeenCalledWith(agentId, record, engineId);
    expect(await send({ ...request("editor"), engineId: "other" })).toMatchObject({ status: 409, content: { outcome: "refused", reason: "engine-mismatch" } });
    expect(await send({ ...request("editor"), agentId: "bound", record: { ...record, id: "bound", version: 2 } })).toMatchObject({ status: 200, content: { outcome: "ok" } });
    expect(await send({ ...request("editor"), agentId: "missing", record: { ...record, id: "missing" } })).toMatchObject({ status: 400, content: { outcome: "refused", reason: "unknown-agent" } });
    expect((await send({ ...request("editor"), agentId: "down", record: { ...record, id: "down" } }))?.status).toBe(503);
    post.mockClear().mockResolvedValueOnce({ statusCode: 400, content: JSON.stringify({ error: "shape" }) });
    await send(request("editor"));
    expect(post.mock.calls.map(([url, { content }]) => [url, Object.hasOwn(JSON.parse(content) as object, "appVersion")])).toEqual([["http://runner.invalid:8090/v1/entry-check", false]]);
  });

  it("forwards a near-limit record with 50 full-length role ids and rejects an oversized body", async () => {
    const { send, check } = await caller();
    const candidate = { ...record, padding: "" };
    candidate.padding = "a".repeat(MAX_RECORD_BYTES - 1 - Buffer.byteLength(JSON.stringify(candidate)));
    expect((await send({ ...request("editor"), manageAgentRoles: roles, record: candidate }))?.status).toBe(200);
    expect(check).toHaveBeenCalledWith(agentId, candidate, engineId);
    expect((await send({ ...request("editor"), record: { ...record, instructions: "a".repeat(68 * 1024) } }))?.status).toBe(413);
  });

  it("refuses excessive role counts and lengths before forwarding", async () => {
    const { send, post } = await caller();
    expect.soft((await send({ ...request("editor"), manageAgentRoles: [...roles, "extra"] }))?.status).toBe(400);
    expect.soft((await send({ ...request("editor"), manageAgentRoles: [editorRole, "a".repeat(65)] }))?.status).toBe(400);
    expect(post).not.toHaveBeenCalled();
  });

  it("refuses a non-editor with only the fixed reason in the log, and never forwards a wrong signature or kind", async () => {
    const { send, post, warnings } = await caller();
    expect((await send(request("other")))?.status).toBe(403);
    expect(warnings).toEqual([["token-relay: /entry-check refused (editor)"]]);
    expect((await send(request("editor"), "synthetic-wrong"))?.status).toBe(401);
    expect((await send({ ...request("editor"), kind: "entry-check" }))?.status).toBe(400);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("the relay's POST /asker-roles", () => {
  const user = (id: string, type: string, roles: string[], isEnabled = true) => ({ id, username: `${id}.name`, name: "Synthetic Name", emails: [{ address: "synthetic@example.invalid" }], type, roles, isEnabled });
  const directory: Directory = { users: {
    "user-asker-1": user("user-asker-1", "user", ["user"]), "user-guest": user("user-guest", "user", ["guest"]), "bot-rest": user("bot-rest", "user", ["bot"]), "user-idle": user("user-idle", "user", ["user"], false),
    "user-remote": { ...user("user-remote", "user", ["user"]), username: "remote.name:matrix.invalid" }, "user-flag": { ...user("user-flag", "user", ["user"]), federated: true }, "user-isflag": { ...user("user-isflag", "user", ["user"]), isFederated: true },
  }, rooms: {}, roomIds: {} };
  const body = (overrides: Record<string, unknown> = {}) => ({ nonce: crypto.randomUUID(), userId: "user-asker-1", ...overrides });
  async function route() {
    const { apis } = await loaded();
    const found = apis[0]?.endpoints.find((one) => one.path === "asker-roles");
    if (found === undefined) throw new Error("no asker-roles endpoint");
    return found;
  }
  async function post(content: Record<string, unknown>, options: { key?: string; raw?: string; endpoint?: Endpoint } = {}) {
    const endpoint = options.endpoint ?? await route();
    const w = world({ status: 200, body: {} }, undefined, undefined, directory);
    const raw = options.raw ?? JSON.stringify(content);
    return endpoint.post({ headers: signedHeaders(options.key ?? secret, raw), content }, {}, w.read, w.modify);
  }

  it("answers the engine's signed ask with a user's roles, type, whether they are active and whether they are federated, and nothing else about them", async () => {
    // The engine signs with relaySigner (service/consumers/rocketchat-token.ts); the app verifies it.
    const endpoint = await route();
    const content = body();
    const w = world({ status: 200, body: {} }, undefined, undefined, directory);
    const asked = await endpoint.post({ headers: relaySigner(seal(secret))(JSON.stringify(content)), content }, {}, w.read, w.modify);
    expect(asked).toEqual({ status: 200, headers: { "content-type": "application/json" }, content: { found: true, roles: ["user"], type: "user", active: true, federated: false } });
    expect([(await post(body({ userId: "user-guest" }))).content, (await post(body({ userId: "bot-rest" }))).content, (await post(body({ userId: "user-idle" }))).content, (await post(body({ userId: "user-gone" }))).content]).toEqual([
      { found: true, roles: ["guest"], type: "user", active: true, federated: false }, { found: true, roles: ["bot"], type: "user", active: true, federated: false }, { found: true, roles: ["user"], type: "user", active: false, federated: false }, { found: false },
    ]);
    // A colon in the username, or either flag Rocket.Chat sets, is a federated account; the username itself never leaves.
    const remote = await Promise.all(["user-remote", "user-flag", "user-isflag"].map(async (userId) => (await post(body({ userId }))).content));
    expect(remote).toEqual(Array.from({ length: 3 }, () => ({ found: true, roles: ["user"], type: "user", active: true, federated: true })));
    expect(JSON.stringify([asked, remote])).not.toMatch(/Synthetic Name|example\.invalid|\.name|matrix/);
    expect(w.notices).toEqual([]);
  });

  it("refuses anything but the engine's signed ask, and takes each nonce once", async () => {
    const refusals: [string, Awaited<ReturnType<typeof post>>, number, string][] = [
      ["forged secret", await post(body(), { key: "a-forged-secret-value-0123456789" }), 401, "signature"],
      ["body changed after signing", await post(body(), { raw: JSON.stringify(body({ userId: "user-guest" })) }), 401, "signature"],
      ["a field it does not take", await post(body({ username: "someone" })), 400, "shape"],
      ["not a nonce", await post(body({ nonce: "again" })), 400, "shape"],
      ["a bad user id", await post(body({ userId: "user/1" })), 400, "shape"],
      ["too big", await post(body({ pad: "x".repeat(17 * 1024) })), 413, "size"],
    ];
    for (const [what, response, status, reason] of refusals) expect([what, response.status, response.content]).toEqual([what, status, { error: reason }]);
    const endpoint = await route();
    const content = body();
    const raw = JSON.stringify(content);
    expect([(await post(content, { endpoint, raw })).status, (await post(content, { endpoint, raw })).content]).toEqual([200, { error: "replay" }]);
  });
});

describe("/agent <name> status", () => {
  // An owner's view as service/token-agent/status.ts sends it (ADR 0076).
  const owner = { agentName: "Docs Agent", state: "listening", modelRoute: "openai/gpt-6-luna", routeState: "available", toolsActive: 4, files: "thread", commands: "ask", connectorActions: false, memoryRetentionDays: 30, questionLimits: { perHour: 20, perDay: 100 }, serviceVersion: "0.11.1", toolsWithheld: 0, commandsRoomRestricted: true, budget: { percentUsed: 82, state: "warning", scope: "agent", resetsAt: "00:00 UTC" }, metrics: { enabled: false } };
  const unavailable = "This agent is not available right now. Try again in a moment.";
  const run = async (engine: Parameters<typeof world>[0], words = ["docs", "status"], where?: { id: string; type: string }, sender = asker, options: Parameters<typeof loaded>[0] = {}, name = "agent") => {
    const { commands } = await loaded(options);
    const w = world(engine);
    const named = commands.find((command) => command.command === name);
    if (named === undefined) throw new Error(`no /${name} registered`);
    await named.executor(slashContext(words, "thread-1", where, sender), w.read, w.modify, w.http, {});
    return w;
  };

  it("sends the word status alone as a signed status check and shows the answer to the asker only, as fixed lines with the route as code", async () => {
    const shown = await run({ status: 200, body: { outcome: "status", status: owner } }, ["Docs", "STATUS"]);
    expect(shown.forwarded).toEqual([{ url: "http://runner.invalid:8090/relay", signed: true, body: { kind: "status", agentId: "docs", roomId: "chan-listed", roomType: "c", userId: "user-asker-1", username: "support-verify-1", appVersion: expect.any(String) as unknown, nonce: expect.any(String) as unknown } }]);
    expect(shown.notices).toEqual([{ to: "user-asker-1", room: "chan-listed", sender: "relay-bot", text: [
      "Status for `Docs Agent`: listening", "Model route: `openai/gpt-6-luna` (available)", "Tools: 4 active, 0 withheld | Files: thread | Commands: ask (some rooms only) | Acting connectors: off",
      "Memory retention: 30 days | Question limits: 20/hour, 100/day", "Daily budget (agent): 82% used (warning, resets 00:00 UTC)", "Metrics: off", "Service version: 0.11.1",
    ].join("\n") }]);
    expect(shown.sentNotices.map((notice) => [notice["parseUrls"], notice["groupable"]])).toEqual([[false, false]]);
    // An offline owner view, through a shortcut; a field this relay does not know is never shown.
    const offline = { ...owner, state: "needs_token", modelRoute: "unassigned", routeState: "unavailable", routeReason: "model-route-unavailable", toolsWithheld: 2, withheldReasons: ["connector-unreachable", "tool-unapproved"], commandsRoomRestricted: undefined, budget: undefined, metrics: { enabled: true, bind: "loopback", port: 9464 }, later: "https://evil.invalid" };
    const text = (await run({ status: 200, body: { outcome: "status", status: offline } }, ["status"], undefined, asker, { shortcuts: ["qa"] }, "qa")).notices[0]?.text ?? "";
    expect(text.split("\n").slice(0, 2)).toEqual(["Status for `Docs Agent`: needs token", "Model route: none assigned (unavailable: model-route-unavailable)"]);
    expect(text).toContain("Withheld because: connector-unreachable, tool-unapproved\nMetrics: on (loopback, port 9464)");
    expect(text).not.toContain("evil");
    // An admin route (`@<providerId>/<model>`) renders in inline code just like a file route.
    const adminRouteText = (await run({ status: 200, body: { outcome: "status", status: { ...owner, modelRoute: "@team-openai/gpt-4o" } } })).notices[0]?.text ?? "";
    expect(adminRouteText).toContain("Model route: `@team-openai/gpt-4o` (available)");
  });

  it("refuses here, sending nothing, an asker or room the engine's status shape would refuse, and keeps every other text a question", async () => {
    const youCannot = "You can't ask this agent.", notHere = "This agent does not work in this room.";
    for (const [sender, where, notice] of [
      [{ id: "user-asker-1", username: "remote:matrix.invalid" }, undefined, youCannot], [{ id: "user-asker-1", username: "" }, undefined, youCannot],
      [{ id: "user-asker-1", username: "x".repeat(121) }, undefined, youCannot], [{ id: "user-asker-1", username: undefined }, undefined, youCannot],
      [{ id: "user/1", username: "support-verify-1" }, undefined, youCannot], [asker, { id: "omni-1", type: "l" }, notHere], [asker, { id: "chan/1", type: "c" }, notHere],
    ] as const) {
      const refused = await run({ status: 200, body: { outcome: "status", status: owner } }, undefined, where, sender);
      expect([refused.forwarded, refused.notices.map((one) => one.text)]).toEqual([[], [notice]]);
    }
    expect((await run({ status: 200, body: { outcome: "status", status: owner } }, undefined, { id: "dm-asker", type: "d" }, { id: "user-asker-1", username: "x".repeat(120) })).forwarded.map((sent) => sent.body["kind"])).toEqual(["status"]);
    // `/agent status` names an agent and asks nothing; status with more words is a question.
    const bare = await run({ status: 200, body: { outcome: "accepted" } }, ["status"]);
    expect([bare.forwarded, bare.notices.map((one) => one.text)]).toEqual([[], ["Type a question after the agent's name."]]);
    for (const words of [["docs", "status", "please"], ["docs", "what", "is", "the", "status"]]) {
      expect((await run({ status: 200, body: { outcome: "accepted" } }, words)).forwarded.map((sent) => [sent.body["kind"], sent.body["text"]])).toEqual([["slash", words.slice(1).join(" ")]]);
    }
  });

  it("names an engine too old for status and a status rate limit, and gives any answer it cannot check the unavailable notice", async () => {
    const said = async (engine: Parameters<typeof world>[0], words?: string[]) => (await run(engine, words)).notices.map((one) => one.text);
    expect(await said({ status: 400, body: { error: "shape" } })).toEqual(["Status check requires a newer engine release."]);
    expect(await said({ status: 400, body: { error: "shape" } }, ["docs", "hello"])).toEqual([unavailable]);
    expect(await said({ status: 200, body: { outcome: "refused", reason: "status-rate-limit" } })).toEqual(["You've checked status too many times in a minute. Try again in a moment."]);
    expect(await said({ status: 200, body: { outcome: "refused", reason: "asker-not-allowed" } })).toEqual(["You can't ask this agent."]);
    expect(await said({ status: 503, body: { outcome: "unavailable", reason: "not-listening" } })).toEqual([unavailable]);
    for (const status of [
      { ...owner, state: "broken" }, { ...owner, modelRoute: "https://evil.invalid/x" }, { ...owner, modelRoute: "open`ai/x" },
      { ...owner, modelRoute: "@/x" }, { ...owner, modelRoute: "@@acme/x" }, { ...owner, modelRoute: "@-acme/x" }, { ...owner, modelRoute: `@${"p".repeat(64)}/x` },
      { ...owner, toolsActive: -1 }, { ...owner, toolsActive: 1.5 },
      { ...owner, memoryRetentionDays: 3651 }, { ...owner, agentName: "[x](y)" }, { ...owner, budget: { ...owner.budget, percentUsed: 101 } }, { ...owner, withheldReasons: ["secret-tool-name"] },
      { ...owner, metrics: { enabled: true, bind: "0.0.0.0", port: 9464 } }, { ...owner, questionLimits: undefined }, "Docs Agent is fine", undefined,
    ]) expect([status, await said({ status: 200, body: { outcome: "status", status } })]).toEqual([status, [unavailable]]);
  });
});

describe("the relay's POST /update", () => {
  const answerMessage = { id: "reply-1", sender: "bot-buddy", room: "chan-listed", threadId: "thread-1" };
  const blocks = [{ type: "markdown", text: "The checked answer." }];
  const body = (overrides: Record<string, unknown> = {}) => ({ nonce: crypto.randomUUID(), seq: 1, agentId: "buddy-token", botUserId: "bot-buddy", messageId: "reply-1", roomId: "chan-listed", threadId: "thread-1", msg: "The checked answer.", blocks, ...overrides });
  async function update(content: Record<string, unknown> | string, options: { key?: string; at?: number; message?: Parameters<typeof stored>[0]; raw?: string } = {}) {
    const { apis } = await loaded();
    const endpoint = apis[0]?.endpoints[0];
    if (endpoint === undefined) throw new Error("no endpoint");
    const message = stored(options.message ?? answerMessage);
    const w = world({ status: 200, body: {} }, undefined, message);
    const raw = options.raw ?? (typeof content === "string" ? content : JSON.stringify(content));
    const response = await endpoint.post({ headers: signedHeaders(options.key ?? secret, raw, options.at), content }, {}, w.read, w.modify);
    return { response, message, endpoint, w };
  }

  it("is a public route beside POST /notify and POST /asker-roles, signed by the engine's own signer, that changes only the text and blocks of the agent's own answer", async () => {
    const { apis } = await loaded();
    expect(apis.map((api) => [api.visibility, api.security, api.endpoints.map((endpoint) => endpoint.path)])).toEqual([[ApiModule.ApiVisibility.PUBLIC, ApiModule.ApiSecurity.UNSECURE, ["update", "notify", "asker-roles", "oauth-callback", "entry-check"]]]);
    const content = body();
    const raw = JSON.stringify(content);
    // The engine signs with relaySigner (service/consumers/rocketchat-token.ts); the app verifies it.
    const headers = relaySigner(seal(secret))(raw);
    const message = stored(answerMessage);
    const w = world({ status: 200, body: {} }, undefined, message);
    const response = await apis[0]?.endpoints[0]?.post({ headers, content }, {}, w.read, w.modify);
    expect(response).toEqual({ status: 200, headers: { "content-type": "application/json" }, content: { updated: true } });
    expect(message.calls).toEqual(["message:relay-bot", "setText", "setBlocks", "setParseUrls", "finish"]);
    expect(message.state).toEqual({ text: "The checked answer.", blocks, parseUrls: false });
    expect(JSON.stringify(response)).not.toContain("checked answer");
    // A token bot made over REST is `type: "user"` with the bot role: its own answer updates the same way.
    const rest = await update(body(), { message: { ...answerMessage, author: shapes.restBot } });
    expect([rest.response.status, rest.message.state.text]).toEqual([200, "The checked answer."]);
  });

  it("changes nothing for anyone but the engine, a replayed nonce, or a message that is not the agent's bot's own in that room and thread", async () => {
    const refusals: [string, Awaited<ReturnType<typeof update>>, number, string][] = [
      ["forged secret", await update(body(), { key: "a-forged-secret-value-0123456789" }), 401, "signature"],
      ["stale timestamp", await update(body(), { at: Date.now() - 301_000 }), 401, "signature"],
      ["body changed after signing", await update(body(), { raw: JSON.stringify(body({ msg: "something else" })) }), 401, "signature"],
      ["another author", await update(body(), { message: { ...answerMessage, sender: "user-asker-1" } }), 403, "author"],
      ["another agent's bot", await update(body({ botUserId: "bot-scout" })), 403, "author"],
      // The signed id is the author's, but the author holds no bot role: a person, an admin, no roles, an app.
      ["a person named as the bot", await update(body(), { message: { ...answerMessage, author: shapes.person } }), 403, "author"],
      ["an admin named as the bot", await update(body(), { message: { ...answerMessage, author: shapes.admin } }), 403, "author"],
      ["an author without roles", await update(body(), { message: { ...answerMessage, author: shapes.noRoles } }), 403, "author"],
      ["an app user", await update(body(), { message: { ...answerMessage, author: shapes.app } }), 403, "author"],
      ["another room", await update(body({ roomId: "chan-other" })), 403, "room"],
      ["another thread", await update(body({ threadId: "thread-2" })), 403, "thread"],
      ["no thread named for a thread message", await update(body({ threadId: undefined })), 403, "thread"],
      ["no bot user named", await update(body({ botUserId: undefined })), 400, "shape"],
      ["no such message", await update(body({ messageId: "reply-9" })), 404, "unknown-message"],
      ["an image field", await update(body({ blocks: [{ type: "context", elements: [{ type: "image", image_url: "https://images.invalid/x.png" }] }] })), 400, "shape"],
      ["an escaped image field", await update(JSON.stringify(body({ blocks: [] })).replace('"blocks":[]', '"blocks":[{"\\u0069mage_url":"https://images.invalid/x.png"}]')), 400, "shape"],
      ["a field it does not take", await update(body({ sender: "bot-buddy" })), 400, "shape"],
      ["not a nonce", await update(body({ nonce: "again" })), 400, "shape"],
      ["zero seq", await update(body({ seq: 0 })), 400, "shape"],
      ["fractional seq", await update(body({ seq: 1.5 })), 400, "shape"],
      ["non-numeric seq", await update(body({ seq: "1" })), 400, "shape"],
      ["non-boolean final", await update(body({ final: "yes" })), 400, "shape"],
      ["too big", await update(body({ msg: "x".repeat(130 * 1024) })), 413, "size"],
      ["too big in utf-8 bytes", await update(body({ msg: "\u00e9".repeat(70 * 1024) })), 413, "size"],
    ];
    for (const [what, { response, message }, status, reason] of refusals) {
      expect([what, response.status, response.content]).toEqual([what, status, { error: reason }]);
      expect([what, message.calls.filter((call) => call.startsWith("set") || call === "finish")]).toEqual([what, []]);
    }
    // Quoting a forbidden key name inside plain message prose is allowed.
    const quotedIcon = await update(body({ msg: 'Quote "icon": "x" in text.' }));
    expect([quotedIcon.response.status, quotedIcon.message.state.text]).toEqual([200, 'Quote "icon": "x" in text.']);
    // One nonce, once: the same signed body again is a replay, and changes nothing more.
    const { endpoint, w, message } = await update(body());
    const again = body({ seq: 2 });
    const raw = JSON.stringify(again);
    const first = await endpoint.post({ headers: signedHeaders(secret, raw), content: again }, {}, w.read, w.modify);
    const replayed = await endpoint.post({ headers: signedHeaders(secret, raw), content: again }, {}, w.read, w.modify);
    expect([first.status, replayed.status, replayed.content]).toEqual([200, 409, { error: "replay" }]);
    expect(message.calls.filter((call) => call === "finish")).toHaveLength(2);
  });

  it("serializes concurrent updates per message so a slow progress write never overwrites a final answer", async () => {
    const { apis } = await loaded();
    const endpoint = apis[0]?.endpoints[0];
    if (endpoint === undefined) throw new Error("no endpoint");
    let enteredFirst: () => void = () => undefined;
    let releaseFirst: () => void = () => undefined;
    const firstInFinish = new Promise<void>((resolve) => { enteredFirst = resolve; });
    const holdFirst = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let finishCalls = 0;
    const message = stored({
      ...answerMessage,
      onFinish: () => {
        finishCalls += 1;
        if (finishCalls === 1) {
          enteredFirst();
          return holdFirst;
        }
        return undefined;
      },
    });
    const w = world({ status: 200, body: {} }, undefined, message);
    const post = (content: Record<string, unknown>) => endpoint.post({ headers: signedHeaders(secret, JSON.stringify(content)), content }, {}, w.read, w.modify);

    const slow = post(body({ seq: 1, msg: "Still searching...", blocks: [{ type: "markdown", text: "Still searching..." }] }));
    await firstInFinish;
    const final = post(body({ seq: 2, final: true, msg: "The final answer.", blocks: [{ type: "markdown", text: "The final answer." }] }));
    await drainMicrotasks();
    // seq=2 waits on the per-message lock until seq=1 exits finish().
    expect(message.calls.filter((call) => call === "finish")).toHaveLength(1);
    releaseFirst();
    const [firstResp, finalResp] = await Promise.all([slow, final]);
    expect([firstResp.status, finalResp.status]).toEqual([200, 200]);
    expect(message.committed).toEqual(["Still searching...", "The final answer."]);
    expect(message.state).toEqual({ text: "The final answer.", blocks: [{ type: "markdown", text: "The final answer." }], parseUrls: false });
  });

  it("refuses stale seq updates and any update after final:true with 409 stale and zero mutations", async () => {
    const { apis } = await loaded();
    const endpoint = apis[0]?.endpoints[0];
    if (endpoint === undefined) throw new Error("no endpoint");
    const message = stored(answerMessage);
    const w = world({ status: 200, body: {} }, undefined, message);
    const post = (content: Record<string, unknown>) => endpoint.post({ headers: signedHeaders(secret, JSON.stringify(content)), content }, {}, w.read, w.modify);

    const committed = await post(body({ seq: 2, final: true, msg: "The final answer.", blocks: [{ type: "markdown", text: "The final answer." }] }));
    expect(committed.status).toBe(200);
    const callsAfterFinal = message.calls.length;

    const earlier = await post(body({ seq: 1, msg: "Late progress.", blocks: [{ type: "markdown", text: "Late progress." }] }));
    const afterFinal = await post(body({ seq: 3, msg: "After final.", blocks: [{ type: "markdown", text: "After final." }] }));
    expect([earlier.status, earlier.content]).toEqual([409, { error: "stale" }]);
    expect([afterFinal.status, afterFinal.content]).toEqual([409, { error: "stale" }]);
    expect(message.calls).toHaveLength(callsAfterFinal);
    expect(message.state).toEqual({ text: "The final answer.", blocks: [{ type: "markdown", text: "The final answer." }], parseUrls: false });
  });
});

describe("the answer's buttons", () => {
  async function click(actionId: string, value: string, engine: Parameters<typeof world>[0], message = stored({ id: "reply-1", sender: "bot-scout", room: "chan-listed", blocks: [{ type: "markdown", text: "answer" }, { type: "context_actions", blockId: "token-agent-feedback" }, { type: "actions", blockId: "token-agent-answer" }] }), messageRoom = "chan-listed") {
    const { app } = await loaded();
    const w = world(engine, undefined, message);
    const context = {
      getInteractionData: () => ({ actionId, value, message: { id: "reply-1", threadId: "thread-1", room: { id: messageRoom } }, user: { id: "user-asker-1", username: "support-verify-1" }, room: { id: "chan-listed" } }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    };
    await app.executeBlockActionHandler(context, w.read, w.http, {}, w.modify);
    await drainMicrotasks();
    return { ...w, message };
  }

  it("a taken Retry removes only the Retry row from the named bot's answer; a refused one, or a person's message, keeps it", async () => {
    // The engine takes the click, or already has it, and names the bot that wrote the answer.
    for (const body of [{ outcome: "accepted", botUserId: "bot-scout" }, { outcome: "refused", reason: "duplicate", botUserId: "bot-scout" }]) {
      const taken = await click("token-agent-retry", "scout-token:reply-1", { status: 200, body });
      expect(taken.message.state.blocks.map((block) => block["type"])).toEqual(["markdown", "context_actions"]);
      expect(taken.message.calls).toEqual(["message:relay-bot", "setBlocks", "setParseUrls", "finish"]);
      expect(taken.message.state.parseUrls).toBe(false);
    }
    const rest = await click("token-agent-retry", "scout-token:reply-1", { status: 200, body: { outcome: "accepted", botUserId: "bot-scout" } }, stored({ id: "reply-1", sender: "bot-scout", author: shapes.restBot, room: "chan-listed", blocks: [{ type: "actions", blockId: "token-agent-answer" }] }));
    expect(rest.message.state.blocks).toEqual([]);
    const refused = await click("token-agent-retry", "scout-token:reply-1", { status: 200, body: { outcome: "refused", reason: "not-requester" } });
    expect([refused.message.calls, refused.notices.map((notice) => notice.text)]).toEqual([[], ["Only the person who asked can retry this answer."]]);
    // No bot named, or a person's own message under that id: nothing changes.
    const unnamed = await click("token-agent-retry", "scout-token:reply-1", { status: 200, body: { outcome: "accepted" } });
    expect(unnamed.message.calls).toEqual([]);
    const person = await click("token-agent-retry", "scout-token:reply-1", { status: 200, body: { outcome: "accepted", botUserId: "user-asker-1" } }, stored({ id: "reply-1", sender: "user-asker-1", author: shapes.person, room: "chan-listed", blocks: [{ type: "actions", blockId: "token-agent-answer" }] }));
    expect(person.message.calls.filter((call) => call !== "message:relay-bot")).toEqual([]);
    // A button value naming another message than the one clicked is never forwarded.
    expect((await click("token-agent-retry", "scout-token:reply-2", { status: 200, body: { outcome: "accepted" } })).forwarded).toEqual([]);
  });

  it("forwards a thumbs click, signed, as a vote on the answer it is under, and tells only the voter, in that thread, what their click did", async () => {
    const voted = await click("token-agent-vote", "down:scout-token:reply-1", { status: 200, body: { outcome: "accepted", recorded: "new" } });
    expect(voted.forwarded.map((sent) => [sent.signed, sent.body["kind"], sent.body["agentId"], sent.body["replyId"], sent.body["vote"], sent.body["roomId"]])).toEqual([[true, "vote", "scout-token", "reply-1", "down", "chan-listed"]]);
    // The answer itself never changes: it is every viewer's message, and the note is the voter's own.
    expect([voted.notices, voted.sentNotices.map((notice) => notice["threadId"]), voted.message.calls]).toEqual([[{ to: "user-asker-1", room: "chan-listed", text: "Thanks, I've noted your 👎.", sender: "relay-bot" }], ["thread-1"], []]);
    // A second click changes the vote, or the same one again is shown as already given.
    expect((await click("token-agent-vote", "up:scout-token:reply-1", { status: 200, body: { outcome: "accepted", recorded: "changed" } })).notices.map((notice) => notice.text)).toEqual(["Changed to 👍."]);
    expect((await click("token-agent-vote", "up:scout-token:reply-1", { status: 200, body: { outcome: "accepted", recorded: "same" } })).notices.map((notice) => notice.text)).toEqual(["You already gave this 👍."]);
    // An engine from before the note says only accepted.
    expect((await click("token-agent-vote", "down:scout-token:reply-1", { status: 200, body: { outcome: "accepted" } })).notices.map((notice) => notice.text)).toEqual(["Thanks, I've noted your 👎."]);
    expect((await click("token-agent-vote", "up:scout-token:reply-1", { status: 200, body: { outcome: "refused", reason: "vote_limit" } })).notices.map((notice) => notice.text)).toEqual(["You've rated as many answers as you can in an hour. Try again later."]);
    expect((await click("token-agent-vote", "up:scout-token:reply-1", { status: 200, body: { outcome: "refused", reason: "unknown-answer" } })).notices.map((notice) => notice.text)).toEqual(["This answer can't be rated."]);
    // Who is asking could not be checked: the agent is unavailable, never "you can't ask".
    expect((await click("token-agent-vote", "up:scout-token:reply-1", { status: 200, body: { outcome: "refused", reason: "asker-roles-unavailable" } })).notices.map((notice) => notice.text)).toEqual(["This agent is not available right now. Try again in a moment."]);
    for (const value of ["sideways:scout-token:reply-1", "up:scout-token"]) expect((await click("token-agent-vote", value, { status: 200, body: { outcome: "accepted" } })).forwarded).toEqual([]);
  });

  it("puts a vote's notice in the answer's thread only when the vote was taken and the answer is in the click's room", async () => {
    const threadOf = async (body: Record<string, unknown>, messageRoom?: string) => {
      const sent = (await click("token-agent-vote", "down:scout-token:reply-1", { status: 200, body }, undefined, messageRoom)).sentNotices;
      return sent.map((notice) => [notice["text"], notice["threadId"]]);
    };
    expect(await threadOf({ outcome: "accepted", recorded: "new" })).toEqual([["Thanks, I've noted your 👎.", "thread-1"]]);
    // A refused click may name another room's answer: its notice stays in the room, with no thread.
    expect(await threadOf({ outcome: "refused", reason: "unknown-answer" })).toEqual([["This answer can't be rated.", undefined]]);
    expect(await threadOf({ outcome: "accepted", recorded: "new" }, "chan-other")).toEqual([["Thanks, I've noted your 👎.", undefined]]);
  });

  it("forwards each of an approval card's four choices, signed, on the clicked message, and tells the person when a choice was not offered", async () => {
    const actionId = "0b6c3f6e-2f4a-4d8e-9a51-7c2d1e0f9a3b";
    for (const decision of ["approve", "approve-thread", "approve-room", "deny"]) {
      const sent = await click("token-agent-approval", `${decision}:scout-token:${actionId}`, { status: 200, body: { outcome: "accepted" } });
      expect(sent.forwarded.map((one) => [one.signed, one.body["kind"], one.body["decision"], one.body["actionId"], one.body["replyId"]])).toEqual([[true, "approval", decision, actionId, "reply-1"]]);
    }
    expect((await click("token-agent-approval", `approve-room:scout-token:${actionId}`, { status: 200, body: { outcome: "refused", reason: "approval-once-only" } })).notices.map((notice) => notice.text)).toEqual(["This request can only be approved once. Choose Approve or Deny."]);
    for (const value of [`approve-forever:scout-token:${actionId}`, `approve-room:scout-token:${actionId}:extra`, "approve-room:scout-token:not-a-uuid"]) expect((await click("token-agent-approval", value, { status: 200, body: { outcome: "accepted" } })).forwarded).toEqual([]);
  });
});

describe("the relay's POST /notify and the /agent room hint", () => {
  // A synthetic workspace: the agent's bot, people of every kind, and rooms the bot and the asker are or are not in.
  const user = (id: string, type: string, roles: string[], isEnabled = true) => ({ id, username: id, type, roles, isEnabled });
  const room = (id: string, type: string, slugifiedName: string) => ({ id, type, slugifiedName });
  const directory: Directory = {
    users: {
      "bot-buddy": user("bot-buddy", "bot", ["bot"]), "bot-rest": user("bot-rest", "user", ["bot"]), "user-asker-1": user("user-asker-1", "user", ["user"]),
      "user-guest": user("user-guest", "user", ["guest"]), "user-anon": user("user-anon", "user", ["anonymous"]), "user-idle": user("user-idle", "user", ["user"], false),
      "user-botrole": user("user-botrole", "user", ["user", "bot"]), "user-app": user("user-app", "app", ["app"]),
    },
    rooms: {
      "chan-here": room("chan-here", "c", "general"), "chan-docs": room("chan-docs", "c", "docs"), "chan-unjoined": room("chan-unjoined", "c", "secret-unjoined"),
      "group-mine": room("group-mine", "p", "team-private"), "group-other": room("group-other", "p", "hidden-group"), "group-here": room("group-here", "p", "here-group"),
      "dm-asker": room("dm-asker", "d", ""), "dm-other": room("dm-other", "d", ""), "omni-1": room("omni-1", "l", "visitor"),
      ...Object.fromEntries(["a", "b", "c", "d", "e", "f", "g"].map((name) => [`chan-${name}`, room(`chan-${name}`, "c", `room-${name}`)])),
    },
    roomIds: {
      "bot-buddy": ["chan-here", "chan-docs", "group-mine", "group-other", "dm-asker", "chan-a", "chan-b", "chan-c", "chan-d", "chan-e", "chan-f", "chan-g"],
      "user-asker-1": ["chan-here", "chan-docs", "group-mine", "group-here", "dm-asker"],
    },
  };
  const body = (overrides: Record<string, unknown> = {}) => ({ nonce: crypto.randomUUID(), agentId: "buddy-token", botUserId: "bot-buddy", roomId: "chan-here", userId: "user-asker-1", agentName: "Buddy", roomIds: ["chan-docs", "chan-unjoined", "group-mine", "group-other"], dmAllowed: true, ...overrides });
  async function endpoint() {
    const { apis } = await loaded();
    const found = apis[0]?.endpoints.find((one) => one.path === "notify");
    if (found === undefined) throw new Error("no notify endpoint");
    return found;
  }
  async function post(content: Record<string, unknown> | string, options: { key?: string; at?: number; raw?: string; route?: Endpoint } = {}) {
    const route = options.route ?? await endpoint();
    const w = world({ status: 200, body: {} }, undefined, undefined, directory);
    const raw = options.raw ?? (typeof content === "string" ? content : JSON.stringify(content));
    const response = await route.post({ headers: signedHeaders(options.key ?? secret, raw, options.at), content }, {}, w.read, w.modify);
    return { response, w, route };
  }
  const line = (rest: string) => `\`Buddy\` does not answer in this room.${rest}`;

  it("tells only the person, privately, the agent's rooms the bot is in, a private group only when they are in it too, and a DM when one would do", async () => {
    // The engine signs with relaySigner (service/consumers/rocketchat-token.ts); the app verifies it.
    const content = body();
    const raw = JSON.stringify(content);
    const route = await endpoint();
    const w = world({ status: 200, body: {} }, undefined, undefined, directory);
    const response = await route.post({ headers: relaySigner(seal(secret))(raw), content }, {}, w.read, w.modify);
    expect(response).toEqual({ status: 200, headers: { "content-type": "application/json" }, content: { notified: true } });
    expect(w.notices).toEqual([{ to: "user-asker-1", room: "chan-here", sender: "relay-bot", text: line(" Ask it in #docs, #team-private or in a direct message.") }]);
    expect(w.sentNotices.map((notice) => [notice["parseUrls"], notice["groupable"]])).toEqual([[false, false]]);
    // Nothing of a room the person may not see, or one the bot is not in, reaches them.
    for (const hidden of ["hidden-group", "secret-unjoined"]) expect(w.notices[0]?.text).not.toContain(hidden);
    const cases: [Record<string, unknown>, string][] = [
      [{ roomIds: ["chan-docs"], dmAllowed: false }, line(" Ask it in #docs.")],
      [{ roomIds: [], dmAllowed: true }, line(" Ask it in a direct message.")],
      [{ roomIds: ["chan-a", "chan-b", "chan-c", "chan-d", "chan-e", "chan-f", "chan-g", "chan-a"], dmAllowed: false }, line(" Ask it in #room-a, #room-b, #room-c, #room-d, #room-e and 2 more.")],
      // In a DM and a private group the person is in; with a REST-made bot.
      [{ roomId: "dm-asker", roomIds: ["chan-docs"], dmAllowed: false }, line(" Ask it in #docs.")],
      [{ roomId: "group-here", botUserId: "bot-rest", roomIds: [], dmAllowed: true }, line(" Ask it in a direct message.")],
    ];
    const rest = { ...directory, roomIds: { ...directory.roomIds, "bot-rest": directory.roomIds["bot-buddy"] ?? [] } };
    for (const [overrides, text] of cases) {
      const one = world({ status: 200, body: {} }, undefined, undefined, rest);
      const content = body({ userId: "user-asker-1", agentId: `buddy-${String(cases.findIndex(([o]) => o === overrides))}`, ...overrides });
      const answer = await route.post({ headers: signedHeaders(secret, JSON.stringify(content)), content }, {}, one.read, one.modify);
      expect([answer.status, one.notices.map((notice) => notice.text)]).toEqual([200, [text]]);
    }
  });

  it("sends nothing when no room the person can see and no DM is left to name, while /agent still says the agent does not answer here", async () => {
    // Only a private group the person is not in, a room the bot is not in, and one that is gone: nowhere to send them.
    const nowhere = { roomIds: ["group-other", "chan-unjoined", "chan-missing"], dmAllowed: false };
    const route = await endpoint();
    const silent = await post(body(nowhere), { route });
    expect([silent.response.status, silent.response.content, silent.w.notices]).toEqual([200, { notified: false, reason: "no-visible-destination" }, []]);
    // The cooldown was left as it was: a hint with somewhere to go follows at once.
    expect((await post(body(), { route })).response.content).toEqual({ notified: true });
    const { commands } = await loaded();
    const w = world({ status: 200, body: { outcome: "refused", reason: "room-not-listed", hint: { agentName: "Buddy", ...nowhere }, botUserId: "bot-buddy" } }, undefined, undefined, directory);
    await commands[0]?.executor(slashContext(["buddy", "hello"], undefined, { id: "chan-here", type: "c" }), w.read, w.modify, w.http, {});
    expect(w.notices.map((notice) => notice.text)).toEqual([line("")]);
    expect(w.notices[0]?.text).not.toContain("hidden-group");
  });

  it("tells one person about one agent at most once a minute, answering notified: false meanwhile", async () => {
    const realNow = Date.now;
    let offsetMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + offsetMs);
    try {
      const route = await endpoint();
      const first = await post(body(), { route });
      const again = await post(body(), { route });
      const otherAgent = await post(body({ agentId: "scout-token" }), { route });
      expect([first.response.content, again.response.content, otherAgent.response.content]).toEqual([{ notified: true }, { notified: false, reason: "cooldown" }, { notified: true }]);
      expect([first.w.notices.length, again.w.notices.length, otherAgent.w.notices.length]).toEqual([1, 0, 1]);
      offsetMs += 60_000;
      const later = await post(body(), { route });
      expect([later.response.content, later.w.notices.length]).toEqual([{ notified: true }, 1]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("B3 delivers the engine's signed wait and refusal notices privately, throttling repeats without hiding a different outcome", async () => {
    const route = await endpoint();
    const w = world("down", undefined, undefined, directory);
    const target = { roomId: "chan-here", userId: asker.id };
    const sender = { agentId: "buddy-token", botUserId: "bot-buddy" };
    const send = relayNotifier({
      url: "http://rc.invalid/notify", ...sender, sign: relaySigner(seal(secret)), log: () => undefined,
      fetch: async (_url, init) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
        const response = await route.post({ headers, content: init?.body }, {}, w.read, w.modify);
        return Response.json(response.content, { status: response.status });
      },
    });
    const signal = new AbortController().signal;
    await send({ ...target, reason: "queued", threadId: "thread-1" }, signal);
    await send({ ...target, reason: "user_busy", threadId: "thread-1" }, signal);
    await send({ ...target, reason: "busy" }, signal);
    await send({ ...target, reason: "busy" }, signal);
    for (const reason of ["hourly_limit", "daily_limit", "questions-disabled", "answered-in-dm", "ask-in-dm"] as const) await send({ ...target, reason }, signal);
    const recipient = { to: asker.id, room: target.roomId, sender: "relay-bot" };
    expect(w.notices).toEqual([
      { ...recipient, text: "Your question to this agent is queued behind other questions." },
      { ...recipient, text: "Your earlier question to this agent is still running. Try again once it has answered." },
      { ...recipient, text: "This agent is busy right now. Try again in a moment." },
      { ...recipient, text: "You've asked this agent as many questions as it takes in an hour. Try again later." },
      { ...recipient, text: "You've asked this agent as many questions as it takes in a day. Try again tomorrow." },
      { ...recipient, text: "This agent is not taking questions right now." },
      { ...recipient, text: "I answered you in a direct message." },
      { ...recipient, text: "Ask me in a direct message to use your own account." },
    ]);
    expect(w.sentNotices.map((notice) => [notice["threadId"], notice["parseUrls"]])).toEqual([["thread-1", false], ["thread-1", false], ...Array.from({ length: 6 }, () => [undefined, false])]);
    const privateNotes = w.notices.slice(-2);
    for (const reason of ["answered-in-dm", "ask-in-dm"] as const) await send({ ...target, reason }, signal);
    expect(w.notices.slice(8)).toEqual(privateNotes);
    const fixed = { ...target, ...sender, reason: "busy" };
    for (const invalid of [{ ...fixed, text: "custom" }, { ...fixed, reason: "custom" }, { ...fixed, threadId: "bad id" }, body({ reason: "busy" })]) {
      const bad = await post({ ...invalid, nonce: crypto.randomUUID() }, { route });
      expect([bad.response.status, bad.w.notices]).toEqual([400, []]);
    }
  });

  it("refuses anything but the engine's signed notice for a person in a channel, group or DM they are in, and tells no one", async () => {
    const refusals: [string, Awaited<ReturnType<typeof post>>, number, string][] = [
      ["forged secret", await post(body(), { key: "a-forged-secret-value-0123456789" }), 401, "signature"],
      ["stale timestamp", await post(body(), { at: Date.now() - 301_000 }), 401, "signature"],
      ["body changed after signing", await post(body(), { raw: JSON.stringify(body({ agentName: "Other" })) }), 401, "signature"],
      ["a field it does not take", await post(body({ text: "any words" })), 400, "shape"],
      ["a missing field", await post(body({ dmAllowed: undefined })), 400, "shape"],
      ["not a nonce", await post(body({ nonce: "again" })), 400, "shape"],
      ["a link in the name", await post(body({ agentName: "Buddy https://x.invalid" })), 400, "shape"],
      ["brackets in the name", await post(body({ agentName: "[Buddy](x)" })), 400, "shape"],
      ["a backtick in the name", await post(body({ agentName: "Buddy `x`" })), 400, "shape"],
      ["a control character in the name", await post(body({ agentName: "Bud\ndy" })), 400, "shape"],
      ["an empty name", await post(body({ agentName: " " })), 400, "shape"],
      ["a name over 80 characters", await post(body({ agentName: "x".repeat(81) })), 400, "shape"],
      ["51 rooms", await post(body({ roomIds: Array.from({ length: 51 }, (_, at) => `chan-${String(at)}`) })), 400, "shape"],
      ["a room id that is not one", await post(body({ roomIds: ["chan docs"] })), 400, "shape"],
      ["a bad person id", await post(body({ userId: "user/1" })), 400, "shape"],
      ["too big", await post(body({ roomIds: [], agentName: "Buddy", pad: "x".repeat(17 * 1024) })), 413, "size"],
      ["a person named as the bot", await post(body({ botUserId: "user-asker-1" })), 403, "bot"],
      ["an unknown bot", await post(body({ botUserId: "bot-gone" })), 403, "bot"],
      ["a guest", await post(body({ userId: "user-guest" })), 403, "user"],
      ["an anonymous user", await post(body({ userId: "user-anon" })), 403, "user"],
      ["an inactive person", await post(body({ userId: "user-idle" })), 403, "user"],
      ["a bot as the person", await post(body({ userId: "bot-buddy" })), 403, "user"],
      ["a person with the bot role", await post(body({ userId: "user-botrole" })), 403, "user"],
      ["an app user", await post(body({ userId: "user-app" })), 403, "user"],
      ["an unknown person", await post(body({ userId: "user-gone" })), 403, "user"],
      ["livechat", await post(body({ roomId: "omni-1" })), 403, "room"],
      ["an unknown room", await post(body({ roomId: "chan-gone" })), 403, "room"],
      ["a private group the person is not in", await post(body({ roomId: "group-other" })), 403, "room"],
      ["a DM the person is not in", await post(body({ roomId: "dm-other" })), 403, "room"],
    ];
    for (const [what, { response, w }, status, reason] of refusals) {
      expect([what, response.status, response.content]).toEqual([what, status, { error: reason }]);
      expect([what, w.notices]).toEqual([what, []]);
    }
    // One nonce, once.
    const route = await endpoint();
    const content = body();
    const raw = JSON.stringify(content);
    const first = await post(content, { route, raw });
    const replayed = await post(content, { route, raw });
    expect([first.response.status, replayed.response.status, replayed.response.content, replayed.w.notices]).toEqual([200, 409, { error: "replay" }, []]);
  });

  it("gives /agent's room refusal the same line when the engine sends a hint, and the plain room notice without one", async () => {
    const { commands } = await loaded();
    const hint = { agentName: "Buddy", roomIds: ["chan-docs", "chan-unjoined", "group-mine", "group-other"], dmAllowed: true };
    const slash = async (answer: Record<string, unknown>, where: { id: string; type: string } = { id: "chan-here", type: "c" }) => {
      const w = world({ status: 200, body: { outcome: "refused", ...answer } }, undefined, undefined, directory);
      await commands[0]?.executor(slashContext(["buddy", "hello"], undefined, where), w.read, w.modify, w.http, {});
      return w.notices.map((notice) => notice.text);
    };
    const hinted = line(" Ask it in #docs, #team-private or in a direct message.");
    for (const reason of ["room-not-listed", "room-not-joined", "room-type"]) expect([reason, await slash({ reason, hint, botUserId: "bot-buddy" })]).toEqual([reason, [hinted]]);
    expect(await slash({ reason: "room-type", hint, botUserId: "bot-buddy" }, { id: "dm-asker", type: "d" })).toEqual([hinted]);
    // The same words POST /notify writes for the same hint.
    const notified = await post(body({ roomIds: hint.roomIds }));
    expect(notified.w.notices.map((notice) => notice.text)).toEqual([hinted]);
    const plain = "This agent does not work in this room.";
    for (const answer of [{ reason: "room-not-listed" }, { reason: "room-not-listed", hint }, { reason: "room-not-listed", botUserId: "bot-buddy" }, { reason: "room-not-listed", hint: { ...hint, agentName: "[x](y)" }, botUserId: "bot-buddy" }]) {
      expect(await slash(answer)).toEqual([plain]);
    }
    expect(await slash({ reason: "room-type", hint, botUserId: "bot-buddy" }, { id: "omni-1", type: "l" })).toEqual([plain]);
    expect(await slash({ reason: "asker-guest", hint, botUserId: "bot-buddy" })).toEqual(["You can't ask this agent."]);
    // In a DM, a person who is in none of the agent's rooms is told where it works, with no DM offered.
    const elsewhere = { ...hint, dmAllowed: false };
    expect(await slash({ reason: "asker-no-allowed-room", hint: elsewhere, botUserId: "bot-buddy" }, { id: "dm-asker", type: "d" })).toEqual([line(" Ask it in #docs, #team-private.")]);
    expect(await slash({ reason: "asker-no-allowed-room", hint: elsewhere, botUserId: "bot-buddy" })).toEqual(["You can't ask this agent."]);
    expect(await slash({ reason: "room-not-joined", hint, botUserId: "bot-buddy" }, { id: "dm-asker", type: "d" })).toEqual([plain]);
    expect(await slash({ reason: "dm-not-joined", hint, botUserId: "bot-buddy" }, { id: "dm-asker", type: "d" })).toEqual([plain]);
    const dmSlash = world({ status: 200, body: { outcome: "refused", reason: "room-not-joined", hint, botUserId: "bot-buddy" } }, undefined, undefined, directory);
    await commands[0]?.executor(slashContext(["buddy", "hello"], undefined, { id: "dm-asker", type: "d" }), dmSlash.read, dmSlash.modify, dmSlash.http, {});
    expect(dmSlash.forwarded).toEqual([{ url: "http://runner.invalid:8090/relay", signed: true, body: { kind: "slash", agentId: "buddy", roomId: "dm-asker", userId: "user-asker-1", username: "support-verify-1", text: "hello", appVersion: expect.any(String) as unknown, nonce: expect.any(String) as unknown } }]);
    expect(dmSlash.notices.map((notice) => notice.text)).toEqual([plain]);
    // D4: when an agent is not in the room in default mode, both POST /notify and /agent tell the asker how to add it.
    const notJoinedLine = "`Buddy` isn't in this room yet. Anyone who can add members here can add it, then ask again.";
    const notJoined = await post(body({ roomIds: [], dmAllowed: false, notJoined: true }));
    expect([notJoined.response.status, notJoined.response.content, notJoined.w.notices.map((n) => n.text)]).toEqual([200, { notified: true }, [notJoinedLine]]);
    expect(await slash({ reason: "room-not-joined", hint: { agentName: "Buddy", roomIds: [], dmAllowed: false, notJoined: true }, botUserId: "bot-buddy" })).toEqual([notJoinedLine]);
  });
});

const adminSecret = "synthetic-admin-secret-synthetic-admin-secret";
const anAdministrator = { id: "admin-1", username: "admin.one", roles: ["user", "admin"], type: "user", isEnabled: true };
const administrators = { "admin-1": anAdministrator };
const actingAdmin = { id: "admin-1", username: "admin.one" };

/**
 * The engine's own admin listener app (service/admin/http.ts) behind the relay's http accessor, over a vote table of
 * `votes` synthetic rows, and every request it answered, notice sent and view opened or updated. The UI controller
 * offers only openSurfaceView and updateSurfaceView: a stacked or deprecated modal call throws.
 */
function adminWorld(options: {
  users?: Record<string, unknown>; values?: Record<string, string>; votes?: number;
  rooms?: Record<string, { id: string; type: string; slugifiedName: string }>; roomIds?: Record<string, string[]>;
  owners?: Record<string, { id: string }[]>; moderators?: Record<string, { id: string }[]>;
  failJoin?: Set<string>; failLeave?: Set<string>;
} = {}) {
  const engineLog: Record<string, unknown>[] = [], asked: { method: string; url: string; status: number }[] = [];
  const notices: { text: string; parseUrls: unknown }[] = [], views: { how: string; view: Record<string, unknown>; triggerId: unknown; to: string }[] = [];
  const joined: { roomId: string; userId: string; actorId: string }[] = [], left: { roomId: string; usernames: string[] }[] = [];
  const at = Date.UTC(2026, 11, 10);
  const rows = Array.from({ length: options.votes ?? 0 }, (_, n) => ({ agent_id: "agent-a", reply_id: `reply-${String(n)}`, room_id: "chan-1", thread_id: "", down_count: 1, up_count: 0,
    first_down_at: new Date(at - n * 60_000), last_down_at: new Date(at - n * 60_000), triage_status: n === 0 ? "wontfix" : null }));
  const db = { query: (_text: string, params: unknown[] = []) => Promise.resolve({ rows: rows.slice(0, Number(params[4])), rowCount: 0 }) };
  const engine = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(crypto.randomBytes(32).toString("hex")), appKey: adminAppKey(seal(adminSecret)),
    tokens: { lookup: () => undefined, noteUse: () => undefined } as unknown as TokenCache, store: { schema: "agent_memory" } as AdminStore, db, log: (line) => { engineLog.push(line); } });
  const values: Record<string, string> = { engine_url: "http://runner.invalid:8090", relay_secret: secret, admin_url: "http://engine.invalid:8091", admin_secret: adminSecret, ...options.values };
  const users: Record<string, unknown> = options.users ?? administrators, rooms = options.rooms ?? {}, roomIds = options.roomIds ?? {};
  const owners = options.owners ?? {}, moderators = options.moderators ?? {}, failJoin = options.failJoin ?? new Set<string>(), failLeave = options.failLeave ?? new Set<string>();
  const send = (method: string) => async (url: string, init: { headers: Record<string, string>; content?: string }) => {
    const response = await engine.fetch(new Request(url, { method, headers: init.headers, ...(init.content === undefined ? {} : { body: init.content }) }));
    asked.push({ method, url, status: response.status });
    return { statusCode: response.status, content: await response.text() };
  };
  const http = { get: send("GET"), post: send("POST") };
  const read = {
    getEnvironmentReader: () => ({ getSettings: () => ({ getValueById: (id: string) => Promise.resolve(values[id]) }) }),
    getUserReader: () => ({ getAppUser: () => Promise.resolve({ id: "relay-bot" }), getById: (id: string) => Promise.resolve(users[id]), getUserRoomIds: (id: string) => Promise.resolve([...(roomIds[id] ?? [])]) }),
    getRoomReader: () => ({ getById: (id: string) => Promise.resolve(rooms[id]), getOwners: (id: string) => Promise.resolve(owners[id] ?? []), getModerators: (id: string) => Promise.resolve(moderators[id] ?? []), getLeaders: () => Promise.resolve([]) }),
  };
  const ui = new Proxy({}, { get: (_, name) => {
    if (name !== "openSurfaceView" && name !== "updateSurfaceView") throw new Error(`the relay touched ui.${String(name)}`);
    return (view: Record<string, unknown>, context: { triggerId?: unknown }, user: { id: string }) => { views.push({ how: name, view, triggerId: context.triggerId, to: user.id }); return Promise.resolve(); };
  } });
  const notifier = { notifyUser: (_user: unknown, message: { text: string; parseUrls?: unknown }) => { notices.push({ text: message.text, parseUrls: message.parseUrls }); return Promise.resolve(); } };
  const extender = {
    extendRoom: (roomId: string, actor: { id: string }) => { const added: { id: string }[] = []; return Promise.resolve({ roomId, actorId: actor.id, added, addMember: (m: { id: string }) => { added.push(m); } }); },
    finish: (built: { roomId: string; actorId: string; added: { id: string }[] }) => {
      if (failJoin.has(built.roomId)) return Promise.reject(new Error("join failed"));
      for (const m of built.added) { joined.push({ roomId: built.roomId, userId: m.id, actorId: built.actorId }); const list = roomIds[m.id] ?? (roomIds[m.id] = []); if (!list.includes(built.roomId)) list.push(built.roomId); }
      return Promise.resolve();
    },
  };
  const deleter = {
    removeUsersFromRoom: (roomId: string, usernames: string[]) => {
      if (failLeave.has(roomId)) return Promise.reject(new Error("leave failed"));
      left.push({ roomId, usernames: [...usernames] });
      for (const name of usernames) {
        const match = Object.values(users).find((u) => typeof u === "object" && u !== null && (u as { username?: string }).username === name) as { id?: string } | undefined;
        if (match?.id && roomIds[match.id]) roomIds[match.id] = roomIds[match.id]!.filter((id) => id !== roomId);
      }
      return Promise.resolve();
    },
  };
  const modify = new Proxy({}, { get: (_, name) => {
    if (name === "getNotifier") return () => notifier;
    if (name === "getUiController") return () => ui;
    if (name === "getExtender") return () => extender;
    if (name === "getDeleter") return () => deleter;
    throw new Error(`the relay touched modify.${String(name)}`);
  } });
  return { read, http, modify, asked, notices, views, engineLog, rooms, roomIds, owners, moderators, failJoin, failLeave, joined, left };
}

const adminContext = (words: string[], sender: { id: string; username: unknown } = actingAdmin) => ({ ...slashContext(words, undefined, { id: "chan-listed", type: "c" }, sender), getTriggerId: () => "trigger-1" });
/** Every text a view shows, in order: section and context text, then each button's label. */
const viewTexts = (view: Record<string, unknown>): string[] => (view["blocks"] as { text?: { text: string }; elements?: { text: string | { text: string } }[] }[])
  .flatMap((block) => block.text !== undefined ? [block.text.text] : (block.elements ?? []).map((element) => typeof element.text === "string" ? element.text : element.text.text));
interface ViewButton { accessibility_label?: string; actionId: string; text: { text: string }; value: string }
function viewButton(view: Record<string, unknown>, label: string) {
  for (const block of view["blocks"] as { accessory?: ViewButton; elements?: ViewButton[] }[]) {
    if (block.accessory?.accessibility_label === label) return block.accessory;
    const button = block.elements?.find((one) => one.text.text === label);
    if (button) return button;
  }
  return undefined;
}
const buttonValue = (view: Record<string, unknown>, label: string): string => viewButton(view, label)?.value ?? "";

const adminRow = (id: string, model = "small") => ({
  id, source: "admin", revision: 2, token: "set", custody: "sealed-db",
  agent: { agent: { agentId: id, userId: `bot-${id}`, roomScope: { roomIds: ["private-room"] } },
    profile: { instructions: "private-instructions", model: { provider: "example", id: model }, tools: ["docs_read"], skills: { ids: ["search"] } },
    limits: { running: 2, perHour: 5, perDay: 20 } },
});
const demoAgent = adminRow("atlas");

/** One synthetic reply for the packaged relay and the CLI's real admin client. */
async function agentScreens(items: unknown[], detail: unknown = demoAgent, status = 200) {
  const { app, commands } = await loaded();
  const admin = commands.find((one) => one.command === "agent-admin")!;
  const second = { ...anAdministrator, id: "admin-2" };
  const w = adminWorld({ users: { ...administrators, [second.id]: second, member: { ...anAdministrator, id: "member", roles: ["user"] } } });
  const calls: string[] = [];
  const reply = (path: string) => path === "/v1/admin/agents" ? { items } : detail;
  const http = { get: async (url: string, init: { headers: Record<string, string> }) => {
    const path = new URL(url).pathname;
    calls.push(`${init.headers["x-agent-core-actor"] ?? ""} ${path}`);
    if (!init.headers["x-agent-core-signature"]?.startsWith("v1=")) throw new Error("unsigned");
    return { statusCode: status, content: JSON.stringify(reply(path)) };
  } };
  const open = (...args: string[]) => admin.executor(adminContext(["agents", ...args]), w.read, w.modify, http, {});
  const view = () => w.views.at(-1)?.view ?? {};
  const click = (label: string, user = actingAdmin, alter = (value: string) => value) => {
    const button = viewButton(view(), label)!;
    return app.executeBlockActionHandler({
      getInteractionData: () => ({ actionId: button.actionId, value: alter(button.value), container: { type: "view", id: "current" }, triggerId: "trigger", user }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, w.read, http, {}, w.modify);
  };
  const cliCalls: string[] = [];
  const cli = async (id?: string) => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(url instanceof Request ? url.url : url).pathname;
      cliCalls.push(path);
      return Response.json(reply(path), { status });
    });
    const client = adminClient({ url: "https://engine.invalid", token: seal(crypto.randomBytes(32).toString("hex")) });
    const driver = { name: "remote", team: "demo", show: async () => ({ services: [] }), admin: async () => client };
    try {
      const run = id === undefined ? listAgents : showAgent;
      return render(await run({ args: id === undefined ? [] : [id], driver, where: "demo", root: ".", flags: {} }).catch(unexpected), false);
    } finally { fetch.mockRestore(); }
  };
  return { ...w, calls, cliCalls, view, click, open, cli, denied: () => admin.executor(adminContext(["agents"], { id: "member", username: "member" }), w.read, w.modify, http, {}) };
}

describe("/agent-admin agents", () => {
  it("keeps the list private and sends nothing for a member while an administrator can open it", async () => {
    const w = await agentScreens([]);
    await w.denied();
    expect([w.calls, w.views, w.notices]).toEqual([[], [], [{ text: "Only a workspace administrator can use /agent-admin.", parseUrls: false }]]);
    await w.open();
    expect(w.views[0]?.how).toBe("openSurfaceView");
    expect(viewTexts(w.view())).toContain("No agents configured.");
  });

  it("opens a named page agent read-only with the refused save visible in both views", async () => {
    const page = { id: "dyn-a1", name: "Travel guide", botUsername: "guide.bot", source: "page", listening: true, routeState: "available",
      summary: { rooms: 2, onlyListedRooms: true, askerMode: "selected_users", model: "example/small", toolCount: 3 },
      lastRefusal: { at: "2026-12-01T10:30:00Z", reason: "workspace-files-disabled", advice: "Ask the operator to enable files." } };
    const warning = "Travel guide could not apply the last save on 2026-12-01 at 10:30 UTC. "
      + "The previous version is still in use. Ask the operator to enable files.";
    const w = await agentScreens([{ ...adminRow("old"), held: "retired" }, page], page);
    await w.open();
    expect(viewTexts(w.view())).toContain("1 agent, 1 needs attention");
    expect(viewTexts(w.view())).toContain("@guide.bot · Listening · Agents page · ID dyn-a1");
    expect(viewTexts(w.view())).toContain(warning);
    await w.click("Open Travel guide");
    expect(w.calls.at(-1)).toBe("admin-1 /v1/admin/agents/dyn-a1");
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining(["Travel guide", "Who may ask: selected users", "Tools: 3", "Read only here. To edit this agent, open Administration → AI Center → Agents in the workspace.", "Lessons"]));
    expect(viewTexts(w.view())).not.toContain("Edit");
    expect(JSON.stringify(w.view())).not.toContain("/admin/ai-center/agents");
    expect(viewTexts(w.view())).toContain(warning);
  });

  it("refuses a member privately on View and Next without an engine read", async () => {
    const items = Array.from({ length: 11 }, (_, i) => ({ id: `agent-${String(i)}`, source: "file" }));
    for (const button of ["Open agent-0", "Next"]) {
      const w = await agentScreens(items);
      await w.open();
      await w.click(button, { id: "member", username: "member" });
      expect(w.calls).toEqual(["admin-1 /v1/admin/agents"]);
      expect(w.views).toHaveLength(2);
      expect(w.views[1]).toMatchObject({ how: "updateSurfaceView", to: "member" });
      expect(viewTexts(w.view())).toEqual(["Only a workspace administrator can use /agent-admin.", "Back"]);
    }
  });

  it("refuses offer as an agent ID before a typed, clicked or CLI lookup can read the offer route", async () => {
    const w = await agentScreens([adminRow("offer")], adminRow("offer"));
    await w.open();
    await w.click("Open offer");
    await w.open("offer");
    const cli = await w.cli("offer");
    expect([...w.calls, ...w.cliCalls]).toEqual(["admin-1 /v1/admin/agents"]);
    expect(w.notices).toEqual([{ text: "No agent has that ID.", parseUrls: false }]);
    expect(viewTexts(w.view())).toContain("No agent has that ID.");
    expect(cli).toMatch(/^BLOCKED +No agent has that ID\./);
  });

  it("sends missing or unreadable tokens to the operator unless admin custody is sealed", async () => {
    const items = [
      { ...adminRow("oak"), custody: "host-ref", token: "missing" },
      { ...adminRow("elm"), custody: "host-ref", token: "unreadable", held: "token-unreadable" },
      { ...adminRow("pine"), custody: undefined, token: "unreadable" },
      { ...adminRow("fir"), custody: "unknown", token: "missing" },
    ];
    const w = await agentScreens(items, items[1]);
    await w.open();
    for (const list of [viewTexts(w.view()).join("\n"), await w.cli()]) {
      for (const id of ["oak", "fir"]) expect(list).toContain(`${id}: This agent has no token. Ask the operator to add this agent's token.`);
      for (const id of ["elm", "pine"]) expect(list).toContain(`${id}: The engine cannot read this agent's token. Ask the operator to replace this agent's token.`);
    }
    await w.click("Open elm");
    for (const detail of [viewTexts(w.view()).join("\n"), await w.cli("elm")]) {
      expect(detail).toContain("Ask the operator to replace this agent's token.");
      expect(detail).not.toContain("host-ref");
    }
  });

  it.each([
    [{ listening: true, routeState: "available" }, "Listening. If you have access, ask the agent a question."],
    [{ listening: false, routeState: "available" }, "Not listening. Ask the operator to check the agent's connection."],
    [{ routeState: "available" }, "The engine cannot tell whether this agent is listening. Check again in a moment."],
    [{ routeState: "disabled" }, "This agent's model route is disabled. Ask the operator to enable the model route."],
    [{ routeState: "disabled", listening: false }, "This agent's model route is disabled. Ask the operator to enable the model route."],
    [{ routeState: "unavailable", listening: false }, "Not listening. The model route is unavailable. Ask the operator to check the model route."],
    [{ routeState: "unavailable", listening: true }, "Listening. The model route is unavailable. Ask the operator to check the model route."],
    [{ routeState: "unavailable" }, "The engine cannot tell whether this agent is listening. The model route is unavailable. Ask the operator to check the model route."],
    [{ routeState: "future-state", listening: true }, "Listening. The model route status is unknown. Check again in a moment."],
    [{ listening: true }, "Listening. No model route matches this agent. Choose a model with a matching route in this agent's settings."],
    [{ listening: false }, "Not listening. No model route matches this agent. Choose a model with a matching route in this agent's settings."],
  ] as const)("shows the same listener and route advice on both lists and details for %j", async (facts, advice) => {
    const row = { ...demoAgent, ...facts };
    const w = await agentScreens([row], row);
    await w.open();
    const line = `atlas: ${advice}`;
    const shown = advice.startsWith("Listening. If") ? "Listening · Admin · ID atlas" : line;
    expect(viewTexts(w.view())).toContain(shown);
    expect(await w.cli()).toContain(line);
    await w.click("Open atlas");
    expect(viewTexts(w.view())).toContain(shown);
    expect(await w.cli("atlas")).toContain(line);
  });

  it("sends a missing route to the model owner and a disabled page route to the operator", async () => {
    const refused = { id: "elm", source: "page", listening: false, routeState: "disabled" };
    const w = await agentScreens([{ id: "fern", source: "file", listening: false }, { id: "oak", source: "page", listening: true }, refused], refused);
    await w.open();
    for (const text of [viewTexts(w.view()).join(" "), await w.cli()]) {
      expect(text).toContain("This agent is managed in the registry file. Ask the operator to set a model route for this agent.");
      expect(text).toContain("This agent is managed on the Agents page. Its owner can fix this on the Agents page.");
    }
    await w.click("Open elm");
    for (const text of [viewTexts(w.view()).join(" "), await w.cli("elm")]) {
      expect(text).toContain("elm: This agent's model route is disabled. This agent is managed on the Agents page. Ask the operator to enable the model route.");
    }
  });

  const pageFix = "Its owner can fix this on the Agents page.";
  const remedies: [state: string, sentence: string, admin: string, file?: string, page?: string][] = [
    ["configured", "Configured.", ""],
    ["retiring", "This agent is retiring.", "Check again after removal finishes."],
    ["retired", "This agent has retired.", "Use a new agent ID.", "Ask the operator to use a new agent ID in the registry file.", pageFix],
    ["token-missing", "This agent has no token.", "Add this agent's token.", "Ask the operator to add this agent's token.", pageFix],
    ["token-unreadable", "The engine cannot read this agent's token.", "Replace this agent's token.", "Ask the operator to replace this agent's token.", pageFix],
    ["identity-taken", "Held because another agent uses this bot account.", "Create a new agent with its own agent ID and bot account.", "Ask the operator to set a different bot account in the registry file.", pageFix],
    ["identity-held-by-admin-agent", "Held because another agent uses this bot account.", "Create a new agent with its own agent ID and bot account.", "Ask the operator to set a different bot account in the registry file.", pageFix],
    ["agent-id-retired", "Held because this agent ID is reserved.", "Create a new agent with a different agent ID.", "Ask the operator to give it a different agent ID in the registry file.", pageFix],
    ["id-held-by-admin-agent", "Held because this agent ID is reserved.", "Create a new agent with a different agent ID.", "Ask the operator to give it a different agent ID in the registry file.", pageFix],
    ["agent-limit-reached", "Held because the engine's agent limit is reached.", "Ask the operator to raise the agent limit or remove an agent."],
    ["unknown-hold", "This agent is on hold.", "Ask the operator to check the hold reason."],
  ];
  it.each(remedies)("names the manager before the action for %s in both lists", async (state, sentence, admin, file = admin, page = admin) => {
    const facts = state === "configured" ? {} : { listening: true, routeState: "disabled",
      ...(state.startsWith("token-") ? { token: state.slice(6) } : { held: state }) };
    const luna = { id: "luna", source: "page", ...facts };
    const w = await agentScreens([{ ...demoAgent, ...facts }, { id: "fern", source: "file", ...facts }, luna], luna);
    await w.open();
    const lines = [
      `atlas: ${sentence} ${admin}`.trimEnd(),
      `fern: ${sentence}`, `This agent is managed in the registry file. ${file}`.trimEnd(),
      ...state === "configured" ? ["luna: Managed on the Agents page. Its owner turns it on or off there."]
        : [`luna: ${sentence}`, `This agent is managed on the Agents page. ${page}`.trimEnd()],
    ];
    const rendered = viewTexts(w.view()).join(" ");
    if (state === "retired") expect(rendered).toBe("No agents configured. New agent Back");
    else if (state !== "configured") for (const line of lines) expect(rendered).toContain(line);
    expect((await w.cli()).split("\n").slice(1).map((line) => line.replace(/^Evidence/, "").trim())).toEqual([
      lines[0], lines.slice(1, 3).join(" "), lines.slice(3).join(" "),
    ]);
    if (state === "configured") {
      await w.click("Open luna");
      expect(viewTexts(w.view())).toContain("Configured · Agents page · ID luna");
      expect(viewTexts(w.view())).not.toContain("This agent is managed on the Agents page.");
    }
  });

  it("keeps private fields and codes off the lists and opens the same details by button and command", async () => {
    const w = await agentScreens([demoAgent, { ...adminRow("echo"), held: "identity-taken" },
      { ...adminRow("iris"), token: "unreadable", held: "token-unreadable" }, { id: "luna", source: "page" },
      { id: "fern", source: "file", held: "agent-id-retired" }]);
    await w.open();
    const cli = await w.cli();
    expect(w.views).toHaveLength(1);
    const chat = viewTexts(w.view()).join("\n");
    for (const text of [chat, cli]) {
      expect(text).not.toMatch(/ready|private-room|private-instructions|revision|token set|identity-taken|token-unreadable|agent-id-retired|sealed-db/i);
    }
    await w.click("Open atlas");
    expect(w.calls).toEqual(["admin-1 /v1/admin/agents", "admin-1 /v1/admin/agents/atlas"]);
    const shown = viewTexts(w.view()).join("\n");
    for (const text of ["Admin · ID atlas", "Revision: 2", "Token: set", "example/small", "Rooms: 1", "docs_read", "search", "2 at once", "5 per hour", "20 per day"]) expect(shown).toContain(text);
    expect(JSON.stringify(w.view())).not.toMatch(/private-room|private-instructions/);
    await w.open("atlas");
    expect(w.views.at(-1)?.how).toBe("openSurfaceView");
    expect(viewTexts(w.view()).join("\n")).toBe(shown);
  });

  it("keeps the list usable with a model containing punctuation and a missing stored revision, and explains the agent ceiling", async () => {
    const held = { ...adminRow("elm"), revision: 0, held: "agent-limit-reached" };
    const w = await agentScreens([adminRow("oak", "@lab/a+b"), held, demoAgent], held);
    await w.open();
    expect(w.notices).toEqual([]);
    for (const list of [viewTexts(w.view()).join("\n"), await w.cli()]) {
      expect(list).toMatch(/oak: Configured|Configured · Admin · ID oak/);
      expect(list).toContain("elm: Held because the engine's agent limit is reached. Ask the operator to raise the agent limit or remove an agent.");
      expect(list).toMatch(/atlas: Configured|Configured · Admin · ID atlas/);
      expect(list).not.toMatch(/revision|agent-limit-reached/);
    }
    await w.click("Open elm");
    for (const show of [viewTexts(w.view()).join("\n"), await w.cli("elm")]) {
      expect(show).toContain("Revision: not recorded");
      expect(show).toContain("hold code: agent-limit-reached");
    }
  });

  it.each([[401, "unauthorized"], [429, "signin-throttled"]] as const)(
    "gives relay signature advice only in chat for %s %s", async (status, error) => {
      const w = await agentScreens([], { error }, status);
      await w.open("atlas");
      expect(w.notices[0]?.text).toContain("Check that the admin secret in this app's settings matches the engine's.");
      expect(await w.cli("atlas")).toContain("The engine could not verify the admin request.");
    });

  it.each([[404, "agent-not-found", "No agent has that ID."], [503, "coordinator-unavailable", "The engine cannot read agents right now. Try again in a moment."]] as const)(
    "explains %s on a direct lookup with the same fixed sentence as agents show", async (status, error, sentence) => {
      const w = await agentScreens([], { error, message: "private-detail" }, status);
      await w.open("unknown");
      expect(w.notices).toEqual([{ text: sentence, parseUrls: false }]);
      const output = await w.cli("unknown");
      expect(output).toMatch(status === 404 ? /^BLOCKED/ : /^ERROR/);
      expect(output).toContain(sentence);
    });

  it("pages ten agents at a time in place and resets stale, altered or another administrator's navigation", async () => {
    const items = Array.from({ length: 11 }, (_, i) => ({ id: `agent-${String(i)}`, source: "file" }));
    const w = await agentScreens(items);
    await w.open();
    expect(w.views).toHaveLength(1);
    const rows = () => viewTexts(w.view()).filter((line) => line.startsWith("agent-"));
    expect(rows()).toHaveLength(10);
    await w.click("Next");
    expect(rows()).toEqual(["agent-10"]);
    expect(JSON.parse(String(w.view()["private_metadata"]))).toMatchObject({ screen: "agents", page: 1 });
    expect(w.views.at(-1)).toMatchObject({ how: "updateSurfaceView", view: { id: "current" } });
    await w.click("Previous");
    await w.click("Next", { ...actingAdmin, id: "admin-2" });
    expect(w.views.at(-1)?.to).toBe("admin-2");
    expect(w.calls.at(-1)).toBe("admin-2 /v1/admin/agents");
    expect(rows()).toHaveLength(10);
    await w.click("Next", { ...actingAdmin, id: "admin-2" }, (value) => value + "!");
    expect(rows()).toHaveLength(10);
    expect(JSON.parse(String(w.view()["private_metadata"]))).toMatchObject({ screen: "agents", page: 0 });
    items.pop();
    await w.click("Next", { ...actingAdmin, id: "admin-2" });
    expect(rows()).toHaveLength(10);
    expect(viewTexts(w.view())).not.toContain("Next");
  });
});

describe("/agent-admin", () => {
  it("opens the admin view only for a live, local administrator, from a signed read the engine's admin listener takes, and tells anyone else privately, sending nothing", async () => {
    const { commands, warnings } = await loaded();
    const admin = commands.find((command) => command.command === "agent-admin");
    if (admin === undefined) throw new Error("no /agent-admin registered");
    const run = async (users: Record<string, unknown>, values: Record<string, string> = {}, command = admin) => {
      const w = adminWorld({ users, values });
      await command.executor(adminContext([]), w.read, w.modify, w.http, {});
      return w;
    };
    const opened = await run(administrators);
    expect(opened.asked).toEqual([{ method: "GET", url: "http://engine.invalid:8091/v1/admin/overview", status: 200 }]);
    expect(opened.views.map(({ how, view, triggerId, to }) => [how, triggerId, to, JSON.parse(String(view["private_metadata"])) as unknown, viewTexts(view)]))
      .toEqual([["openSurfaceView", "trigger-1", "admin-1", { v: 1, screen: "home", page: 0 }, ["Admin mode: hybrid", "View agents", "View models", "/agent-admin agents lists agents. Add an agent ID to see its details.", "/agent-admin models manages model providers and routes.", "View connectors", "/agent-admin connectors lists connector options. Add an ID to see its details.", "Thumbs-down queue: answers people marked down in the last 7 days, newest first.", "Open the queue", "/agent-admin votes opens the queue directly."]]]);
    expect(opened.notices).toEqual([]);
    // Packaged under another command, the view names that package's admin command.
    const renamed = (await loaded({ command: "agent-token" })).commands.find((command) => command.command === "agent-token-admin");
    if (renamed === undefined) throw new Error("no /agent-token-admin registered");
    expect(viewTexts((await run(administrators, {}, renamed)).views[0]?.view ?? {}).at(-1)).toBe("/agent-token-admin votes opens the queue directly.");
    // Not an administrator, a bot or app role beside admin, deactivated, federated, not a person, or unreadable.
    for (const account of [{ ...anAdministrator, roles: ["user"] }, { ...anAdministrator, roles: ["admin", "bot"] }, { ...anAdministrator, isEnabled: false },
      { ...anAdministrator, username: "admin.one:remote.example" }, { ...anAdministrator, type: "bot" }, { ...anAdministrator, roles: undefined }, undefined]) {
      const refused = await run({ "admin-1": account });
      expect([refused.asked, refused.views, refused.notices]).toEqual([[], [], [{ text: "Only a workspace administrator can use /agent-admin.", parseUrls: false }]]);
    }
    // Settings the engine would refuse send nothing; a secret that is not the engine's is refused by the engine's own check.
    const refusedSettings: Record<string, string>[] = [{ admin_url: "" }, { admin_url: "http://engine.invalid:8091/prefix" }, { admin_secret: "too-short" }, { admin_secret: secret }, { relay_secret: `${adminSecret} ` }];
    for (const values of refusedSettings) {
      const off = await run(administrators, values);
      expect([off.asked, off.views, off.notices.map((notice) => notice.text)]).toEqual([[], [], [expect.stringMatching(/^Admin commands are not set up here/)]]);
    }
    const wrong = await run(administrators, { admin_secret: "another-synthetic-admin-secret-of-length" });
    expect([wrong.asked.map((one) => one.status), wrong.views, wrong.notices.map((notice) => notice.text)]).toEqual([[401], [], [expect.stringMatching(/refused this app's admin signature/)]]);
    // The admin secret is in no notice, view, app log line or engine log line.
    expect(JSON.stringify([opened.notices, opened.views, opened.engineLog, wrong.notices, wrong.engineLog, warnings])).not.toContain(adminSecret);
  });

  it("pages the thumbs-down queue ten rows at a time in the same view, as plain text, and a click it did not write changes nothing", async () => {
    const { app, commands } = await loaded();
    const w = adminWorld({ votes: 23 });
    const admin = commands.find((command) => command.command === "agent-admin");
    if (admin === undefined) throw new Error("no /agent-admin registered");
    await admin.executor(adminContext(["Votes"]), w.read, w.modify, w.http, {});
    const click = async (value: string, container: Record<string, unknown> = { type: "view", id: "host-view-1" }) => app.executeBlockActionHandler({
      getInteractionData: () => ({ actionId: "token-agent-admin", value, container, triggerId: "trigger-2", user: actingAdmin, blockId: "block-1", appId: "app" }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, w.read, w.http, {}, w.modify);
    const page = (n: number) => w.views[n]?.view ?? {};
    expect(await click(buttonValue(page(0), "Next"))).toEqual({ success: true });
    await click(buttonValue(page(1), "Next"));
    expect(w.views.map(({ how, view }) => [how, view["id"], JSON.parse(String(view["private_metadata"])) as unknown, viewTexts(view).filter((text) => !text.startsWith("agent-a"))])).toEqual([
      ["openSurfaceView", undefined, { v: 1, screen: "votes", page: 0 }, ["Thumbs-down answers from the last 7 days, newest first. Rows 1 to 10.", "Back", "Next"]],
      ["updateSurfaceView", "host-view-1", { v: 1, screen: "votes", page: 1 }, ["Thumbs-down answers from the last 7 days, newest first. Rows 11 to 20.", "Back", "Previous", "Next"]],
      ["updateSurfaceView", "host-view-1", { v: 1, screen: "votes", page: 2 }, ["Thumbs-down answers from the last 7 days, newest first. Rows 21 to 23.", "Back", "Previous"]],
    ]);
    expect(viewTexts(page(0)).filter((text) => text.startsWith("agent-a"))).toHaveLength(10);
    expect(viewTexts(page(0))[1]).toBe("agent-a: 1 down, 0 up, last 2026-12-10, wontfix");
    // Each page asked the engine for one row past it, so a next page shows only when one exists.
    expect(w.asked.map((one) => [one.status, new URL(one.url).searchParams.get("limit")])).toEqual([[200, "11"], [200, "21"], [200, "31"]]);
    expect(JSON.stringify(w.views)).not.toContain("mrkdwn");
    // A value the app never wrote, or a click from a message, reads nothing and shows nothing.
    for (const [value, container] of [[JSON.stringify({ v: 1, screen: "votes", page: 50 }), undefined], [JSON.stringify({ v: 1, screen: "votes", page: 1, at: 1 }), undefined], ["votes", undefined],
      [buttonValue(page(0), "Next"), { type: "message", id: "message-1" }]] as const) await click(value, container);
    expect([w.views.length, w.asked.length]).toEqual([3, 3]);
    const source = readdirSync(join(import.meta.dirname, "src")).map((name) => readFileSync(join(import.meta.dirname, "src", name), "utf8")).join("\n");
    expect(source).not.toContain("pushModalView");
  });

  it("signs a write's method, body and If-Match so the engine's sign-in takes it, and a body changed after signing is refused", async () => {
    // Imported here, so the file's other tests still run against a relay that has no admin signer.
    const { adminRequest } = await import("./src/admin-request.ts");
    const w = adminWorld();
    const call = { method: "POST", path: "/quality/triage", body: JSON.stringify({ agentId: "agent-a", replyId: "reply-1", status: "wontfix" }), ifMatch: "\"rev-1\"" } as const;
    // Past sign-in, the nonce, the allowlist and the rate limit, a write stops at the engine's live role check, which this test leaves out.
    expect(await adminRequest(w.read as never, w.http as never, "admin-1", call)).toEqual({ status: 503, body: { error: "role-lookup-unavailable" } });
    const altered = { ...w.http, post: (url: string, init: { headers: Record<string, string>; content?: string }) => w.http.post(url, { ...init, content: init.content?.replace("wontfix", "duplicate") }) };
    expect(await adminRequest(w.read as never, altered as never, "admin-1", call)).toEqual({ status: 401, body: { error: "unauthorized" } });
  });
});

// The packaged relay and both CLI plans use the same synthetic agent store. Only the request consumes a token.
async function forms(live?: { origin: string; token?: string; bots: { id: string; username: string; token: string }[] }, options: { offerSealedBody?: boolean; shortcuts?: readonly string[]; provision?: { id: string; username: string; token: string } } = {}) {
  const { app, commands, warnings, logs } = await loaded(options.shortcuts ? { shortcuts: options.shortcuts } : {});
  const command = commands.find((c) => c.command === "agent-admin")!;
  const actor = { ...anAdministrator };
  const people = [{ username: "guest.one", id: "local-one" }, { username: "guest.two", id: "local-two" },
    ...(live?.bots.map(({ id, username }) => ({ id, username })) ?? [{ username: "helper", id: "bot-atlas" }])];
  // ADR 0087: a provisioning token in the app's settings, and the Rocket.Chat REST calls that make one bot's token.
  const provisioned = options.provision;
  const provisioningToken = crypto.randomBytes(24).toString("hex");
  const site = "https://chat.example.test";
  const made: Record<string, unknown>[] = [], deactivated: string[] = [];
  const rc: { path: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  // The bot accounts the relay made, by username: the first gets the given id, later ones that id plus -2, -3 ...
  const bots = new Map<string, { id: string; roles: string[]; password?: string }>();
  const botBy = (id: unknown) => [...bots.values()].find((bot) => bot.id === id);
  const passwords: string[] = [];
  // Rocket.Chat calls that answer 400, to make one step fail.
  const failing = new Set<string>();
  // The server's Log level, and the Apps HTTP bridge's debug line for every outbound request at level 2 (Rocket.Chat
  // 9.1 http.ts: the request's headers and body, which its redaction does not reach).
  const server = { logLevel: "0", refused: false, deactivate: true as boolean | undefined };
  const debugLog: string[] = [];
  // Rocket.Chat calls held open until released, to stop a create half way as a crash would.
  const held = new Set<string>();
  const waiting: (() => void)[] = [];
  const release = () => { held.clear(); for (const resume of waiting.splice(0)) resume(); };
  // The app's own storage: each record with the associations it was written under.
  const stored: { keys: string[]; data: object }[] = [];
  const keysOf = (records: { getID: () => string }[]) => records.map((r) => r.getID());
  const persistence = {
    updateByAssociations: (records: { getID: () => string }[], data: object) => {
      if (storage.failBotId && "botUserId" in data) return Promise.resolve(null);
      const keys = keysOf(records);
      const index = stored.findIndex((row) => keys.every((key) => row.keys.includes(key)));
      if (index >= 0) stored.splice(index, 1);
      stored.push({ keys, data: structuredClone(data) });
      return Promise.resolve(index >= 0 ? "" : "stored");
    },
    removeByAssociation: (record: { getID: () => string }) => {
      const gone = stored.filter((row) => row.keys.includes(record.getID()));
      for (const row of gone) stored.splice(stored.indexOf(row), 1);
      return Promise.resolve(gone.map((row) => row.data));
    },
  };
  const storage = { down: false, failBotId: false };
  // Users whose lookup by id fails the way a 5xx or a permission error does.
  const unreadable = new Set<string>();
  const persistenceReader = { readByAssociation: (record: { getID: () => string }) => storage.down ? Promise.reject(new Error("storage unavailable")) :
    Promise.resolve(stored.filter((row) => row.keys.includes(record.getID())).map((row) => structuredClone(row.data))) };
  const w = adminWorld({
    values: { ...(live ? { admin_url: live.origin } : {}), ...(provisioned ? { provisioning_user_id: "provisioner-1", provisioning_token: provisioningToken } : {}) },
    users: { [actor.id]: actor, ...Object.fromEntries(people.map((person) => [person.id, person])) },
    rooms: {
      room: { id: "room", type: "c", slugifiedName: "room" },
      other: { id: "other", type: "c", slugifiedName: "other" },
      "room-1": { id: "room-1", type: "c", slugifiedName: "room-1" },
      "room-2": { id: "room-2", type: "c", slugifiedName: "room-2" },
      "priv-mine": { id: "priv-mine", type: "p", slugifiedName: "priv-mine" },
      "priv-secret": { id: "priv-secret", type: "p", slugifiedName: "top-secret-group" },
    },
    roomIds: {
      [actor.id]: ["room", "other", "room-1", "room-2", "priv-mine"],
      "bot-atlas": live ? [] : ["room"],
    },
  });
  const reader = w.read.getUserReader();
  const environment = w.read.getEnvironmentReader();
  const read = { ...w.read,
    getEnvironmentReader: () => ({ ...environment, getServerSettings: () => ({ getValueById: (id: string) =>
      Promise.resolve(id === "Site_Url" ? `${site}/` : id === "Log_Level" ? server.logLevel : undefined) }) }),
    getPersistenceReader: () => persistenceReader,
    getUserReader: () => {
      const asUser = (username: string) => { const bot = bots.get(username); return bot && { id: bot.id, username, type: "bot", appId: "relay-app" }; };
      return { ...reader, getAppUser: () => Promise.resolve({ id: "relay-bot", appId: "relay-app" }),
        // The provisioned username belongs to the bot the relay makes, never to a listed person.
        getByUsername: async (name: string) => asUser(name) ?? (name === provisioned?.username ? undefined : people.find((person) => person.username === name)),
        getById: async (id: string) => {
          if (unreadable.has(id)) throw new Error("users read failed");
          const entry = [...bots.entries()].find(([, bot]) => bot.id === id); return entry ? asUser(entry[0]) : await reader.getById(id); } };
    } };
  const modify = new Proxy({}, { get: (_, name) => {
    // Usernames are unique: of two creates of one name, the second finish fails.
    if (name === "getCreator") return () => ({ startBotUser: (data: Record<string, unknown>) => data, finish: (data: Record<string, unknown>) => {
      const username = String(data["username"]);
      if (provisioned?.id === "null" || provisioned?.id === "undefined") return Promise.resolve(provisioned.id);
      if (bots.has(username)) return Promise.reject(new Error("duplicate username"));
      const id = bots.size === 0 ? provisioned!.id : `${provisioned!.id}-${String(bots.size + 1)}`;
      bots.set(username, { id, roles: ["bot"] });
      made.push(data);
      return Promise.resolve(id);
    } });
    if (name === "getUpdater") return () => ({ getUserUpdater: () => ({ deactivate: (id: string) => { deactivated.push(id); return Promise.resolve(server.deactivate); } }) });
    return (w.modify as Record<string | symbol, unknown>)[name];
  } });
  // Rocket.Chat as provisioning sees it: the administrator's token for users.update and users.delete, the bot's
  // password for login, and the session plus the password's SHA-256 for the personal access token.
  const rocketChat = async (address: string, headers: Record<string, string>, content: string) => {
    const path = address.slice(`${site}/api/v1/`.length);
    const body = JSON.parse(content || "{}") as Record<string, unknown>;
    rc.push({ path, headers, body });
    if (held.has(path)) await new Promise<void>((resolve) => { waiting.push(resolve); });
    const admin = headers["X-User-Id"] === "provisioner-1" && headers["X-Auth-Token"] === provisioningToken;
    const caller = botBy(headers["X-User-Id"]);
    const session = caller !== undefined && headers["X-Auth-Token"] === `session-${caller.id}`;
    const hashed = (text: string | undefined) => crypto.createHash("sha256").update(text ?? "").digest("hex");
    const reply = (statusCode: number, answer: unknown) => ({ statusCode, content: JSON.stringify(answer) });
    if ((path === "users.update" || path === "users.delete") && (!admin || server.refused)) return reply(401, { success: false });
    if (failing.has(path)) return reply(400, { success: false });
    if (path === "users.update") {
      const bot = botBy(body["userId"]);
      const data = body["data"] as { password?: string; roles?: string[] };
      if (bot === undefined) return reply(400, { success: false });
      if (data.password !== undefined) { bot.password = data.password; passwords.push(data.password); }
      if (data.roles !== undefined) bot.roles = data.roles;
      return reply(200, { success: true });
    }
    if (path === "users.delete") {
      const entry = [...bots.entries()].find(([, bot]) => bot.id === body["userId"]);
      if (entry) bots.delete(entry[0]);
      return reply(200, { success: true });
    }
    if (path === "users.updateOwnBasicInfo") {
      const data = body["data"] as { currentPassword?: string; newPassword?: string };
      if (caller === undefined || headers["X-Auth-Token"] !== provisioned?.token || data.currentPassword !== hashed(caller.password)) return reply(400, { success: false });
      caller.password = data.newPassword;
      if (data.newPassword !== undefined) passwords.push(data.newPassword);
      return reply(200, { success: true });
    }
    if (path === "login") {
      const bot = bots.get(String(body["user"]));
      return bot && body["password"] === bot.password ? reply(200, { status: "success", data: { userId: bot.id, authToken: `session-${bot.id}` } }) : reply(401, {});
    }
    if (path === "logout") return reply(session ? 200 : 401, { status: "success" });
    if (path === "users.generatePersonalAccessToken") {
      const answered = headers["x-2fa-method"] === "password" && headers["x-2fa-code"] === hashed(caller?.password);
      const mayMint = caller?.roles.includes("user") === true;
      return session && answered && mayMint && body["bypassTwoFactor"] === true ? reply(200, { token: provisioned?.token, success: true }) : reply(400, { success: false });
    }
    return reply(404, {});
  };
  const wireExport = (name: string): string | undefined => {
    const value: unknown = (wire as Record<string, unknown>)[name];
    return typeof value === "string" ? value : undefined;
  };
  const route = (model: string) => ({ id: `example/${model}`, provider: "example", model, dataPolicySummary: "Local processing." });
  const sealedVersion = wireExport("adminSealedBodyVersion");
  const offer: {
    tools: string[]; skills: string[]; skillsCommit: string; internet: { mode: string; hosts?: string[] };
    toolEntries: { id: string; name: string; effect: string }[];
    skillEntries: { id: string; name: string; state: string; reason?: string; uses: string[]; summary: string }[];
    sealedBody?: string[];
  } = {
    tools: ["docs_read", "workspace_commands"], skills: ["search", "archive"], skillsCommit: "a".repeat(40), internet: { mode: "none" },
    toolEntries: ["docs_read", "workspace_commands"].map((id) => ({ id, name: id, effect: "read" })),
    skillEntries: [{ id: "search", name: "Search", state: "ready", uses: [], summary: "" },
      { id: "archive", name: "Archive", state: "greyed", reason: "Needs files.", uses: [], summary: "" }],
    ...(options.offerSealedBody === false || sealedVersion === undefined ? {} : { sealedBody: [sealedVersion] }),
  };
  const profile = { ...demoAgent.agent.profile, skills: { ids: ["search"], commit: offer.skillsCommit } };
  const agent: typeof demoAgent.agent.agent & {
    roomScope: { mode: string; roomIds: string[]; onlyListedRooms?: boolean };
    askerScope: { mode: string; userIds: string[] };
    approvalPolicy?: Record<string, unknown>;
  } = { ...demoAgent.agent.agent, roomScope: { mode: "channels_only", roomIds: ["room"] }, askerScope: { mode: "all_users", userIds: [] } };
  const current = { ...demoAgent, revision: 3, agent: { ...demoAgent.agent, profile, agent } };
  const calls: string[] = [], signatures: boolean[] = [], matches: string[] = [], audit: string[] = [], patches: unknown[] = [], patchReplies: unknown[] = [];
  const replySkills: { value?: unknown } = {};
  const bridgeLogs: string[] = [], wireBodies: string[] = [], encodingHeaders: (string | undefined)[] = [];
  const canary = crypto.randomBytes(32).toString("hex");
  const tokens: boolean[] = [];
  let nextError: { error: string; fields?: string[]; message?: string } | undefined;
  const engine = { down: false, owned: new Set<string>(), unclear: new Set<string>(), agents: new Map<string, string>() };
  const request = (url: URL, method: string, content: string) => {
    const path = url.pathname.slice("/v1/admin".length);
    calls.push(`${method} ${path}`);
    if (method === "GET" && path === "/agents/full") return { error: "agent-not-found", status: 404 };
    const asked = path.slice("/agents/".length);
    if (method === "GET" && provisioned && path.startsWith("/agents/") && asked.startsWith(provisioned.username) && !asked.includes("/")) {
      if (engine.down || engine.unclear.has(asked)) return { error: "unavailable", status: 503 };
      if (engine.owned.has(asked)) return { error: "agent-owned-by-page", status: 409 };
      const bot = engine.agents.get(asked);
      return bot === undefined ? { error: "agent-not-found", status: 404 }
        : { ...current, id: asked, agent: { ...current.agent, agent: { ...current.agent.agent, agentId: asked, userId: bot } } };
    }
    if (method === "GET") return path === "/routes" ? { items: [route("small"), route("large")] }
      : path === "/agents/offer" ? offer : path === "/agents" ? { items: [current] }
      : path.endsWith("/room-permissions") ? { permissions: { "add-user-to-any-c-room": ["admin"], "add-user-to-any-p-room": [], "add-user-to-joined-room": ["admin", "owner", "moderator"], "remove-user": ["admin", "owner", "moderator"] } }
      : current;
    const { token, ...fields } = JSON.parse(content || "{}") as { token?: { custody: string; value: string }; agent?: typeof current.agent.agent; profile?: typeof current.agent.profile };
    if (token) tokens.push(token.custody === "sealed-db" && token.value === canary && !JSON.stringify(fields).includes(canary));
    const applied = !url.search;
    if (method === "PATCH") patches.push(fields);
    if (applied) audit.push(method);
    if (nextError) { const reply = nextError; nextError = undefined; return reply; }
    if (method === "POST" && provisioned && fields.agent?.agentId.startsWith(provisioned.username)) {
      if (engine.down) return { error: "unavailable", status: 503 };
      if (engine.owned.has(fields.agent.agentId)) return { error: "agent-owned-by-page", status: 409 };
      engine.agents.set(fields.agent.agentId, fields.agent.userId);
    }
    const policy = fields.agent?.approvalPolicy;
    const rank = (mode: unknown) => mode === "full" ? 2 : mode === "allow-list" ? 1 : 0;
    if (policy && rank(policy["internet"]) > rank(offer.internet.mode)) return { error: "over-offer", fields: ["internet", canary], message: canary };
    if (policy?.["internet"] === "allow-list" && (!Array.isArray(policy["allowList"]) || !policy["allowList"].length)) return { error: "internet-allow-list-empty", message: canary };
    if (Array.isArray(fields.profile?.tools) && fields.profile.tools.includes("denied")) return { error: "over-offer", fields: ["denied", canary], message: canary };
    if (fields.profile?.instructions === "invalid") return { error: "token-agent-registry-invalid", fields: ["profile.instructions"], message: canary };
    if (method === "POST" && fields.agent?.agentId === "full") return { error: "agent-limit-reached", message: canary };
    if (method === "POST" && (fields.agent?.agentId === "taken" || /^busy(-[0-9]+)?$/.test(fields.agent?.agentId ?? ""))) return { error: "agent-id-taken", message: canary };
    if (applied && method === "POST" && fields.agent) current.agent = { ...current.agent, agent: fields.agent, profile: fields.profile! };
    if (applied && method === "PATCH" && fields.agent) Object.assign(current.agent.agent, fields.agent);
    if (applied && fields.profile) Object.assign(current.agent.profile, fields.profile);
    const reply = { ok: true, applied, change: "widens", revision: applied ? ++current.revision : current.revision, auditId: "audit-7" };
    return replySkills.value === undefined ? reply : { ...reply, skills: replySkills.value };
  };
  const send = (method: string) => async (address: string, { headers, content = "" }: { headers: Record<string, string>; content?: string }) => {
    if (server.logLevel === "2") debugLog.push(JSON.stringify({ msg: "Making HTTP request", info: { url: address, method, request: { headers, content } } }));
    if (method === "GET" && address.startsWith(`${site}/api/v1/users.info?`)) {
      const query = new URL(address).searchParams;
      if (headers["X-Auth-Token"] !== provisioningToken || headers["X-User-Id"] !== "provisioner-1") return { statusCode: 401, content: "{}" };
      if (query.get("username") === "existing") return { statusCode: 200, content: JSON.stringify({ success: true, user: { username: "existing" } }) };
      const gone = query.get("userId") === "bot-old" || query.get("username") === "ghost";
      return gone ? { statusCode: 400, content: JSON.stringify({ success: false, error: "User not found." }) }
        : { statusCode: 403, content: JSON.stringify({ success: false }) };
    }
    if (address.startsWith(`${site}/`)) return rocketChat(address, headers, content);
    const url = new URL(address);
    if (method === "POST" || method === "PATCH") {
      // Simulate Rocket.Chat server AppHttpBridge at Log_Level=2 double-JSON-serializing outbound options.content.
      bridgeLogs.push(JSON.stringify({ url: address, method, content }));
      wireBodies.push(content);
    }
    let plainContent = content;
    if (method !== "GET") {
      const ifMatch = headers["if-match"] ?? "";
      const encodingHeaderName = wireExport("adminBodyEncodingHeader");
      const encoding = encodingHeaderName === undefined ? undefined : headers[encodingHeaderName];
      encodingHeaders.push(encoding);
      const signed = wire.canonicalAdminString({ method, pathname: url.pathname, query: url.search.slice(1), ifMatch, body: Buffer.from(content), surface: "rc-modal",
        ...(encoding === undefined ? {} : { bodyEncoding: encoding }),
        actor: actingAdmin.id, timestamp: headers["x-agent-core-timestamp"]!, nonce: headers["x-agent-core-nonce"]! });
      const secrets = live?.bots.map((bot) => bot.token) ?? [canary];
      const wireClean = !secrets.some((value) => JSON.stringify([address, headers, content]).includes(value));
      let openedOk = true;
      if (encoding !== undefined && encoding === sealedVersion) {
        const opened = wire.openAdminBodyWithKey(wire.deriveAdminBodyKey(adminSecret), {
          method, pathname: url.pathname, query: url.search.slice(1), ifMatch, surface: "rc-modal",
          timestamp: headers["x-agent-core-timestamp"]!, nonce: headers["x-agent-core-nonce"]!, actor: actingAdmin.id,
        }, Buffer.from(content, "utf8"), 64 * 1024);
        openedOk = opened.ok;
        if (opened.ok) plainContent = opened.plain.toString("utf8");
      }
      signatures.push(headers["x-agent-core-interface"] === "rc-modal" && headers["x-agent-core-actor"] === actingAdmin.id &&
        headers["x-agent-core-signature"] === "v1=" + crypto.createHmac("sha256", adminSecret).update(signed).digest("hex") && wireClean && openedOk);
      matches.push(ifMatch);
    }
    if (live) {
      if (url.origin !== live.origin) throw new Error("unexpected admin origin");
      const response = await fetch(url, { method, headers, ...(content && { body: content }), redirect: "error" });
      w.asked.push({ method, url: url.pathname, status: response.status });
      const text = await response.text();
      if (method === "PATCH") { patches.push(JSON.parse(plainContent) as unknown); patchReplies.push(JSON.parse(text) as unknown); }
      return { statusCode: response.status, content: text };
    }
    const result = request(url, method, plainContent);
    const status = "status" in result && typeof result.status === "number" ? result.status : undefined;
    return { statusCode: "error" in result ? (status ?? (result.error === "over-offer" ? 403 : 409)) : 200, content: JSON.stringify(result) };
  };
  const http = { get: send("GET"), post: send("POST"), patch: send("PATCH"), del: send("DELETE") };
  const open = (...words: string[]) => command.executor(adminContext(["agents", ...words]), read, modify, http, {});
  const view = () => w.views.at(-1)?.view ?? {};
  const click = (label: string) => {
    const value = buttonValue(view(), label);
    expect(Boolean(value)).toBe(true);
    return app.executeBlockActionHandler({ getInteractionData: () => ({ actionId: "token-agent-admin-agents", value, user: actingAdmin,
      container: { type: "view", id: "current" }, triggerId: "trigger" }), getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }) }, read, http, {}, modify);
  };
  const responses: unknown[] = [];
  const submit = async (input: Record<string, unknown>, form = view()) => {
    expect(Boolean(form["submit"])).toBe(true);
    const state: Record<string, unknown> = {};
    for (const { blockId, element } of form["blocks"] as { blockId: string; element?: Record<string, unknown> }[]) {
      if (element) state[blockId] = { [String(element["actionId"])]: input[blockId] ?? element["initialValue"] ?? element["initial_channels"] ?? element["initial_users"] };
    }
    const updateModalViewResponse = (next: Record<string, unknown>) => {
      w.views.push({ how: "modal.update", view: next, triggerId: "trigger", to: actingAdmin.id });
      return { success: true };
    };
    responses.push(await app.executeViewSubmitHandler({ getInteractionData: () => ({ user: actingAdmin, view: { ...form, state, id: "current", hash: "original" } }),
      getInteractionResponder: () => ({ updateModalViewResponse, viewErrorResponse: (error: unknown) => error }) }, read, http, persistence, modify));
  };
  const cli = async (op: "create" | "set" | "show", flags: Record<string, string> = {}, id = "atlas") => {
    const realFetch = globalThis.fetch;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const target = new URL(url instanceof Request ? url.url : url);
      const body = typeof init?.body === "string" ? init.body : "";
      if (live) {
        if (target.origin !== live.origin) throw new Error("unexpected admin origin");
        const response = await realFetch(url, init);
        if (init?.method === "PATCH" && !target.search) patches.push(JSON.parse(body) as unknown);
        return response;
      }
      return Response.json(request(target, init?.method ?? "GET", body));
    });
    const client = adminClient({ url: live?.origin ?? "https://engine.invalid", token: seal(live?.token ?? crypto.randomBytes(32).toString("hex")) });
    const driver = { name: "remote", team: "demo", show: async () => ({ services: [] }), admin: async () => client };
    const context = { args: [id], driver, where: "demo", root: ".", flags };
    try {
      if (op === "show") return render(await showAgent(context), false);
      const plan = await (op === "create" ? createAgent : changeAgent)(context);
      if (!("apply" in plan)) throw new Error("expected plan");
      return [...plan.lines, render(await plan.apply(), false)].join("\n");
    } finally { fetch.mockRestore(); }
  };
  const input = (key: string) => (view()["blocks"] as { blockId: string; element?: { actionId: string; initialValue?: unknown; options?: { text: { text: string }; value: string }[] } }[])
    .find((b) => b.blockId === key)?.element;
  const only = () => input("askers")?.options?.find((o) => o.text.text === "Only selected people")?.value;
  const fieldMessage = (key: string) => {
    const id = input(key)?.actionId;
    return id && (responses.at(-1) as { errors?: Record<string, string> }).errors?.[id];
  };
  const fieldError = (key: string) => Boolean(fieldMessage(key));
  const failNext = (reply: { error: string; fields?: string[]; message?: string }) => { nextError = reply; };
  return { ...w, http, reader, offer, input, failNext, fieldMessage, open, click, submit, view, current, calls, audit, cli, patches, patchReplies, replySkills, actor, matches, signatures, tokens, canary, fieldError, only,
    bridgeLogs, wireBodies, encodingHeaders, warnings, logs, modify, made, deactivated, rc, server, debugLog, held, stored, engine, bots, failing, release, storage, unreadable,
    leaked: () => [...(live ? [...live.bots.map((bot) => bot.token), ...(live.token ? [live.token] : [])] : [canary]), ...(provisioned ? [provisioningToken, ...passwords] : [])]
      .some((value) => JSON.stringify([w.views, w.notices, warnings, logs, audit, responses, debugLog]).includes(value)) };
}

describe("admin forms", () => {
  const roomError = "Pick at least one room when Only these rooms is on, or choose Direct messages only.";
  const dbUrl = process.env["AGENT_CORE_TEST_DATABASE_URL"];
  const pool = dbUrl === undefined ? undefined : new pg.Pool({ connectionString: dbUrl, max: 4 });
  const schemas: string[] = [];
  const dirs: string[] = [];
  const listeners: Awaited<ReturnType<typeof listenAdmin>>[] = [];
  afterAll(async () => {
    for (const listener of listeners) await listener.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    if (pool) {
      try {
        for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
      } finally { await pool.end(); }
    }
  });

  async function startLive(options: { internet?: InternetCeiling; browser?: boolean; provision?: boolean } = {}) {
    const db = pool!;
    const schema = `relay_forms_${crypto.randomUUID().replaceAll("-", "")}`;
    schemas.push(schema);
    await db.query(`create schema "${schema}"`);
    const dir = mkdtempSync(join(tmpdir(), "relay-forms-"));
    dirs.push(dir);
    const kek = join(dir, "kek");
    writeFileSync(kek, JSON.stringify({ activeKeyId: "k1", keys: { k1: crypto.randomBytes(32).toString("base64") } }), { mode: 0o600 });
    const keys = adminKeys({ TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_KEK_FILE: kek }, undefined);
    const store = postgresAdminStore(db, schema), places = postgresPlaceStore(db, schema);
    await store.init();
    await places.init();
    const bot = (id: string, username: string) => ({ id, username, type: "bot", token: crypto.randomBytes(32).toString("hex") });
    const atlas = bot("bot-atlas", "helper"), dm = bot("bot-dm", "dm-helper"), bots = [atlas, dm];
    const skills = await skillsSource(tokenTestTeam(), { "docs-ready": ["needs: docs"], "commands-skill": ["needs: commands"] });
    dirs.push(skills.dir);
    const { team } = skills;
    const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
      AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
    const runner = options.browser === true;
    let reporting = options.internet !== undefined;
    const browserRunner = runner ? { reachable: () => true, ready: () => true, sessions: () => true, doctor: () => reporting ? readyDoctor : undefined } : undefined;
    const settings = {
      team, config,
      ...(options.internet === undefined ? {} : { internet: options.internet }),
      ...(runner ? { filesEnabled: true, commandsEnabled: true, browserRunner } : {}),
    };
    const offer = () => agentOffer({
      bindings: parseRegistry({ agents: [], ...(runner ? { pageBrowser: "allow" } : {}) }),
      team, githubMode: "token",
      ...(options.internet === undefined ? {} : { internet: options.internet }),
      ...(runner ? { filesEnabled: true, commandsEnabled: true, browserRunner, browserAvailable: () => true } : {}),
    });
    const log = () => undefined;
    const agents = adminAgents({
      ...(runner ? { browserEnabled: () => true } : {}),
      db, store, settings, places, ids: agentIds(db, schema, agentState(db, schema, {})), log,
      tokens: agentTokens({ schema, keys, dir: undefined, rcUrl: "https://rc.test.invalid", fetch: fakeRocketChat(bots).fetch, allowedBotRoles: ["bot"] }),
      owners: () => ({ file: new Map(), page: new Map(), names: new Map() }), sharesToken: () => false, admission: placeAdmission(2), freeSeats: () => [], offer,
    });
    await agents.load();
    const coordinator = adminCoordinator({ store, db, documents: agents.specs(), log });
    agents.connect({ coordinator, rejoin: async () => { await agents.refresh(); return { outcome: "applied" }; } });
    await coordinator.start();
    const tokens = tokenCache(store, db, {});
    const minted = await mintToken(db, schema, { label: "cli", scopes: ["write:workspace"], actorId: "root", auditId: crypto.randomUUID() });
    if (minted.replayed) throw new Error("replayed");
    const token = reveal(minted.token);
    await tokens.refresh();
    const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(crypto.randomBytes(32).toString("hex")), appKey: adminAppKey(seal(adminSecret)),
      db, store, log, tokens, coordinator: () => coordinator, agents: () => agents, offer, routes: () => singleRouteCatalogue(config.model, undefined),
      actorRoles: () => async () => ({ ok: true, found: true, active: true, federated: false, roles: ["admin"], type: "user" }) });
    const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, log);
    listeners.push(listener);
    const w = await forms({ origin: `http://127.0.0.1:${listener.port}`, token, bots }, options.provision ? { provision: atlas } : {});
    const { adminRequest } = await import("./src/admin-request.ts");
    const read = async (id: string, status = 200) => {
      const reply = await adminRequest(w.read as never, w.http as never, actingAdmin.id, { method: "GET", path: `/agents/${id}` });
      if (typeof reply === "string") throw new Error(reply);
      expect(reply.status).toBe(status);
      return reply.body;
    };
    return { w, read, atlas, dm, team, dir, token, adminRequest, loseReport: () => { reporting = false; } };
  }

  it.skipIf(!pool)("creates a working agent from a name, a model and where it answers, making its bot and token itself", async () => {
    const { w, read, atlas } = await startLive({ provision: true });
    await w.open("create");
    const inputs = (w.view()["blocks"] as { blockId?: string; element?: unknown }[]).filter((block) => block.element).map((block) => block.blockId);
    expect(inputs).toEqual(["name", "model", "rooms", "room-mode"]);
    await w.submit({ name: "Helper", model: w.input("model")?.options?.[0]?.value, rooms: ["room-1"] });
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining(["Created helper.", "Its bot account is @helper."]));
    expect(await read("helper")).toMatchObject({ source: "admin", token: "set", agent: { agent: { agentId: "helper", userId: atlas.id } } });
    expect(w.made).toEqual([{ username: "helper", name: "Helper", roles: ["bot"], isEnabled: true, type: "bot", appId: "relay-app" }]);
    // The bot holds `user` only while it mints its own token, and ends with `bot` alone, which the engine requires.
    expect(w.rc.map(({ path }) => path)).toEqual(minting);
    expect(w.rc.at(-1)?.body).toEqual({ userId: atlas.id, data: { roles: ["bot"] } });
    expect(w.joined).toEqual([{ roomId: "room-1", userId: atlas.id, actorId: actingAdmin.id }]);
    expect(w.leaked()).toBe(false);
  });

  const minting = ["users.update", "login", "users.generatePersonalAccessToken", "logout", "users.updateOwnBasicInfo", "users.update"];
  const helper = () => ({ id: "bot-helper", username: "helper", token: crypto.randomBytes(32).toString("hex") });
  const later = (minutes: number) => vi.spyOn(Date, "now").mockReturnValue(Date.now() + minutes * 60_000);

  it("refuses to make a bot while Rocket.Chat would log the credentials at Log level 2", async () => {
    const w = await forms(undefined, { provision: helper() });
    w.server.logLevel = "2";
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view()).join(" ")).toContain("Log level is 2");
    expect(viewTexts(w.view()).join(" ")).toContain("clear Provisioning token");
    expect([w.rc, w.made]).toEqual([[], []]);
    // The bridge's debug line saw every request that left, and none carried the provisioning token.
    expect(w.debugLog.length).toBeGreaterThan(0);
    expect(w.leaked()).toBe(false);
  });

  it("lets only one of two creates of the same name make a bot", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    await w.open("create");
    const form = w.view();
    await Promise.all([w.submit({ name: "Helper", model: "example/small" }, form), w.submit({ name: "Helper", model: "example/small" }, form)]);
    expect(w.made).toHaveLength(1);
    expect(w.rc.filter(({ path }) => path === "login")).toHaveLength(1);
    expect(w.rc.some(({ path }) => path === "users.delete")).toBe(false);
    expect(w.views.filter(({ view }) => viewTexts(view).includes("Created helper."))).toHaveLength(1);
    expect(w.stored).toEqual([]);
    expect(w.leaked()).toBe(false);
  });

  // A record as the relay writes it: one per attempt, under the agent ID and the attempt id.
  const attemptRow = (agentId: string, attempt: string, data: Record<string, unknown>) =>
    ({ keys: ["agent-core-provisioning", `agent-core-provisioning:${agentId}`, `agent-core-provisioning:${agentId}:${attempt}`], data: { agentId, attempt, ...data } });

  it("only reports a create that stopped half way: recovery reads the engine, changes nothing, and names the account", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    const committedBot = w.current.agent.agent.userId;
    await w.open("create");
    const form = w.view();
    w.held.add("login");
    void w.submit({ name: "Helper", model: "example/small" }, form);
    await vi.waitFor(() => { expect(w.rc.map(({ path }) => path)).toEqual(["users.update", "login"]); });
    // The process stops here: the bot holds `user` and a random password nobody kept.
    expect(w.bots.get("helper")?.roles).toEqual(["bot", "user"]);
    // An older attempt whose agent the engine holds with that exact bot: only its record goes.
    w.stored.push(attemptRow("atlas", "earlier", { startedAt: 0, botUserId: committedBot }));
    w.held.clear();
    const before = w.rc.length;
    const clock = later(6);
    try {
      await w.open("create");
      expect(viewTexts(w.view()).join(" ")).toContain("Unfinished agent setups: @atlas, @helper. Each may still hold extra access from setup.");
      await w.submit({ name: "Helper", model: "example/small" });
    } finally { clock.mockRestore(); }
    // Rocket.Chat saw only the new create's own calls, for helper-2: recovery made none.
    expect(w.rc.slice(before).map(({ path, body }) => [path, body["userId"] ?? body["user"]])).toEqual(minting.map((path) => [path, path === "login" ? "helper-2" : path === "logout" || path.startsWith("users.generate") || path === "users.updateOwnBasicInfo" ? undefined : "bot-helper-2"]));
    expect(w.bots.get("helper")?.roles).toEqual(["bot", "user"]);
    expect(viewTexts(w.view())).toContain("Created helper-2.");
    expect(w.stored.map(({ data }) => data)).toEqual([expect.objectContaining({ agentId: "helper", botUserId: bot.id })]);
    expect(w.leaked()).toBe(false);
  });

  it("drops a stale attempt's record once Rocket.Chat answers that its account does not exist", async () => {
    const w = await forms(undefined, { provision: helper() });
    // An administrator removed both accounts; the engine cannot say which bot either agent holds.
    w.stored.push(attemptRow("helper-old", "earlier", { startedAt: 0, botUserId: "bot-old" }), attemptRow("ghost", "earlier", { startedAt: 0 }));
    w.engine.unclear.add("helper-old");
    await w.open("create");
    expect(viewTexts(w.view()).join(" ")).toContain("Unfinished agent setups: @ghost, @helper-old.");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view())).toContain("Created helper.");
    expect(w.stored).toEqual([]);
    await w.open("create");
    expect(viewTexts(w.view()).join(" ")).not.toContain("Unfinished agent setups");
    expect(w.leaked()).toBe(false);
  });

  it("keeps a stale attempt's record when the users read fails, and refuses to start when storage cannot be read", async () => {
    const w = await forms(undefined, { provision: helper() });
    w.stored.push(attemptRow("helper-old", "earlier", { startedAt: 0, botUserId: "bot-old" }));
    w.engine.unclear.add("helper-old");
    w.unreadable.add("bot-old");
    // An empty user bridge result followed by a refused REST read also leaves the warning intact.
    w.stored.push(attemptRow("unconfirmed", "empty-read", { startedAt: 0 }), attemptRow("existing", "found", { startedAt: 0 }));
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view())).toContain("Created helper.");
    expect(w.stored.map(({ data }) => data)).toEqual([expect.objectContaining({ attempt: "earlier" }), expect.objectContaining({ attempt: "empty-read" }), expect.objectContaining({ attempt: "found" })]);
    const before = w.rc.length;
    w.storage.down = true;
    await w.open("create");
    await w.submit({ name: "Second", model: "example/small" });
    w.storage.down = false;
    expect(viewTexts(w.view()).join(" ")).toContain("could not make the agent's bot account");
    expect(w.rc.length).toBe(before);
    expect(w.stored).toHaveLength(3);
    expect(w.leaked()).toBe(false);
  });

  it.each(["null", "undefined"])("never uses a stringified denied bot creation result (%s) as a user ID", async (id) => {
    const w = await forms(undefined, { provision: { ...helper(), id } });
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view()).join(" ")).toContain("could not make the agent's bot account");
    expect(w.rc).toEqual([]);
    expect(w.deactivated).toEqual([]);
    expect(w.stored).toEqual([]);
  });

  it("stops before changing roles or minting a token if the new bot ID cannot be recorded", async () => {
    const w = await forms(undefined, { provision: helper() });
    w.storage.failBotId = true;
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view()).join(" ")).toContain("could not make the agent's bot account");
    expect(w.rc.map(({ path }) => path)).toEqual(["users.delete"]);
    expect(w.bots.has("helper")).toBe(false);
    expect(w.stored).toEqual([]);
    expect(w.leaked()).toBe(false);
  });

  it("deletes nothing when an attempt looks stale but its create is still running", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    await w.open("create");
    const form = w.view();
    w.held.add("users.generatePersonalAccessToken");
    const slow = w.submit({ name: "Helper", model: "example/small" }, form);
    await vi.waitFor(() => { expect(w.rc.at(-1)?.path).toBe("users.generatePersonalAccessToken"); });
    w.held.clear();
    const clock = later(6);
    try {
      await w.open("create");
      await w.submit({ name: "Other", model: "example/small" });
    } finally { clock.mockRestore(); }
    expect(viewTexts(w.view())).toContain("Created other.");
    // The paused create resumes untouched and finishes.
    w.release();
    await slow;
    expect(w.rc.some(({ path }) => path === "users.delete")).toBe(false);
    expect(w.deactivated).toEqual([]);
    expect(w.bots.get("helper")?.roles).toEqual(["bot"]);
    expect(w.engine.agents.get("helper")).toBe(bot.id);
    expect(w.leaked()).toBe(false);
  });

  it("keeps the bot when the engine reports the agent owned elsewhere without naming a bot", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    w.engine.owned.add("helper");
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(w.rc.map(({ path }) => path)).toEqual(minting);
    expect(w.bots.get("helper")?.roles).toEqual(["bot"]);
    expect(w.deactivated).toEqual([]);
    expect(viewTexts(w.view()).join(" ")).toContain("was kept");
    expect(w.leaked()).toBe(false);
  });

  it("keeps the bot while the engine's answer is unclear, and never deletes it later", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    w.engine.down = true;
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(w.rc.map(({ path }) => path)).toEqual(minting);
    expect(w.bots.has("helper")).toBe(true);
    expect(viewTexts(w.view()).join(" ")).toContain("was kept");
    expect(w.stored).toHaveLength(1);
    w.engine.down = false;
    const clock = later(6);
    try {
      await w.open("create");
      await w.submit({ name: "Helper", model: "example/small" });
    } finally { clock.mockRestore(); }
    expect(w.rc.some(({ path }) => path === "users.delete")).toBe(false);
    expect(viewTexts(w.view())).toContain("Created helper-2.");
    expect(w.leaked()).toBe(false);
  });

  it("keeps two attempts on one agent ID apart: each removes only its own record", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    await w.open("create");
    const form = w.view();
    w.held.add("login");
    const create = w.submit({ name: "Helper", model: "example/small" }, form);
    await vi.waitFor(() => { expect(w.rc.at(-1)?.path).toBe("login"); });
    // Another attempt on the same agent ID writes its own record meanwhile.
    w.stored.push(attemptRow("helper", "another", { startedAt: Date.now(), botUserId: "bot-another" }));
    w.failNext({ error: "agent-limit-reached" });
    w.release();
    await create;
    // This create's own request deletes its bot on the engine's not-found, and removes only its own record.
    expect(w.rc.at(-1)).toMatchObject({ path: "users.delete", body: { userId: bot.id } });
    expect(w.stored.map(({ data }) => data)).toEqual([expect.objectContaining({ attempt: "another" })]);
    expect(w.leaked()).toBe(false);
  });

  it("keeps an agent whose password change was refused, says so, and logs one fixed line", async () => {
    const bot = helper();
    const w = await forms(undefined, { provision: bot });
    w.failing.add("users.updateOwnBasicInfo");
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view())).toContain("Created helper.");
    expect(viewTexts(w.view()).join(" ")).toContain("first password could not be replaced");
    expect(w.warnings).toContainEqual(["token-relay: bot-password-not-rotated"]);
    expect(w.leaked()).toBe(false);
  });

  it.each([true, false, undefined])("clears a refused setup only on confirmed deactivation after deletion fails (%s)", async (result) => {
    const w = await forms(undefined, { provision: helper() });
    w.server.refused = true;
    w.server.deactivate = result;
    await w.open("create");
    await w.submit({ name: "Helper", model: "example/small" });
    expect(viewTexts(w.view()).join(" ")).toContain("clear Provisioning token");
    expect(w.deactivated).toHaveLength(1);
    expect(w.stored).toHaveLength(result ? 0 : 1);
    expect(viewTexts(w.view()).join(" ")).toContain(result ? "was deactivated" : "was kept");
    expect(w.leaked()).toBe(false);
  });

  it("deletes the bot it made when the engine refuses the new agent", async () => {
    const bot = { id: "bot-full", username: "full", token: crypto.randomBytes(32).toString("hex") };
    const w = await forms(undefined, { provision: bot });
    await w.open("create");
    await w.submit({ name: "Full", model: "example/small" });
    expect(w.made).toHaveLength(1);
    expect(w.rc.at(-1)).toMatchObject({ path: "users.delete", body: { userId: bot.id, confirmRelinquish: true } });
    expect(w.deactivated).toEqual([]);
    expect(viewTexts(w.view()).join(" ")).not.toContain("Created");
    expect(JSON.stringify([w.views, w.notices, w.logs, w.warnings]).includes(bot.token)).toBe(false);
    expect(w.leaked()).toBe(false);
  });

  it.skipIf(!pool)("agent form saves room and DM choices through the real admin routes and preserves rooms on rename", async () => {
    const { w, read, atlas, dm, team, adminRequest } = await startLive();
    await w.open();
    await w.click("New agent");
    const inputs = { id: "atlas", "bot-user": atlas.username, token: atlas.token };
    await w.submit({ ...inputs, "only-listed-rooms": "on", "room-mode": "channels_only" });
    await read("atlas", 404);
    const creates = () => w.asked.filter(({ method, url }) => method === "POST" && url === "/v1/admin/agents").map(({ status }) => status);
    expect(creates()).toEqual([]);
    expect(w.fieldMessage("rooms") === roomError).toBe(true);
    expect(w.leaked()).toBe(false);

    const roomScope = { mode: "channels_only", roomIds: ["room-1"], onlyListedRooms: true };
    await w.submit({ ...inputs, "only-listed-rooms": "on", "room-mode": "channels_only", rooms: roomScope.roomIds });
    expect(viewTexts(w.view())).toContain("Created atlas.");
    const created = await read("atlas");
    expect(created).toMatchObject({ source: "admin", token: "set", revision: 1, agent: { agent: { roomScope } } });
    expect(created).not.toHaveProperty("agent.profile.tools");
    await w.open("create");
    await w.submit({ id: "dm-atlas", "bot-user": dm.username, token: dm.token, "room-mode": "dm_only" });
    expect(viewTexts(w.view())).toContain("Created dm-atlas.");
    expect(creates()).toEqual([201, 201]);
    expect(await read("dm-atlas")).toMatchObject({ agent: { agent: { roomScope: { mode: "dm_only", roomIds: [], onlyListedRooms: false } } } });

    await w.open("edit", "atlas");
    await w.submit({ name: "Atlas Two" });
    expect(w.matches.at(-1)).toBe('"rev-1"');
    expect(w.patches).toEqual([{ profile: { name: "Atlas Two" } }]);
    const renamed = await read("atlas");
    expect(renamed).toMatchObject({ revision: 2, agent: { agent: { roomScope }, profile: { name: "Atlas Two" } } });
    expect(renamed).not.toHaveProperty("agent.profile.tools");
    expect(w.leaked()).toBe(false);

    // K2b: an unrelated chat-form edit keeps a temporarily unavailable skill selected without granting its tool, and leaves usable skills ready.
    const docsTools = ["docs_search", "docs_read"];
    const selectedSkills = { commit: team.skills!.commit, ids: ["docs-ready", "commands-skill"] };
    const attach = await adminRequest(w.read as never, w.http as never, actingAdmin.id, {
      method: "PATCH", path: "/agents/atlas", ifMatch: '"rev-2"', surface: "rc-modal",
      sealBody: true, body: JSON.stringify({ profile: { tools: docsTools, skills: selectedSkills } }),
    });
    if (typeof attach === "string") throw new Error(attach);
    expect(attach.status).toBe(200);
    await w.open("edit", "atlas");
    const skillsBlock = (w.view()["blocks"] as { blockId?: string; element?: { initialValue?: unknown; options?: { value: string; text: { text: string } }[] } }[])
      .find((block) => block.blockId === "skills");
    expect(skillsBlock?.element?.initialValue).toEqual(selectedSkills.ids);
    expect(skillsBlock?.element?.options?.map((one) => [one.value, one.text.text])).toEqual([
      ["docs-ready", "docs-ready"],
      ["commands-skill", "commands-skill (not available)"],
    ]);
    expect(viewTexts(w.view())).toContain("commands-skill (not available): Needs Commands: an operator adds a command runner to this engine.");
    await w.submit({ name: "Atlas Three" });
    expect(w.matches.at(-1)).toBe('"rev-3"');
    expect(w.patches.at(-1)).toEqual({ profile: { name: "Atlas Three" } });
    expect(w.patchReplies.at(-1)).toMatchObject({
      ok: true, applied: true, revision: 4,
      skills: [
        { skill: "docs-ready", state: "ready", uses: ["docs"] },
        { skill: "commands-skill", state: "greyed", reason: "Needs Commands: an operator adds a command runner to this engine.", uses: ["commands"] },
      ],
    });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: name.");
    expect(viewTexts(w.view())).toContain("The skill commands-skill is unavailable for now. Needs Commands: an operator adds a command runner to this engine. The agent answers everything else meanwhile.");
    expect(viewTexts(w.view()).join(" ")).not.toContain("The skill docs-ready");
    expect(viewTexts(w.view()).join(" ")).not.toContain("Removed");
    const keptSkills = await read("atlas");
    expect(keptSkills).toMatchObject({ revision: 4, agent: { agent: { roomScope }, profile: { name: "Atlas Three", tools: docsTools, skills: selectedSkills } } });
    expect(keptSkills).not.toHaveProperty("agent.agent.approvalPolicy.computer");
    expect(w.leaked()).toBe(false);
  });

  it.skipIf(!pool)("agent form removes one approved site when the runner goes offline and refuses to restore it", async () => {
    const hosts = ["docs.example.com", "api.example.com"];
    const { w, read, atlas, loseReport } = await startLive({ internet: { mode: "allow-list", hosts, revision: "1".repeat(64) }, browser: true });
    await w.open("create");
    await w.submit({ id: "atlas", "bot-user": atlas.username, token: atlas.token, rooms: ["room-1"],
      browser: "ask", internet: "approved-sites", "approved-sites": hosts.join("\n") });
    expect(viewTexts(w.view())).toContain("Created atlas.");
    loseReport();
    await w.open("edit", "atlas");
    expect(w.input("internet")?.options?.at(-1)?.text.text).toContain("not allowed on this server");
    await w.submit({ "approved-sites": "docs.example.com" });
    expect(viewTexts(w.view())).toContain("Removed 1 approved site.");
    await w.open("edit", "atlas");
    await w.submit({ "approved-sites": hosts.join("\n") });
    expect(w.fieldError("internet")).toBe(true);
    expect(await read("atlas")).toMatchObject({ revision: 2, agent: { agent: { approvalPolicy: {
      internet: "allow-list", allowList: ["docs.example.com"], browser: "ask",
    } } } });
    expect(w.leaked()).toBe(false);
  });

  it.skipIf(!pool)("agent form and CLI persist the same approved-site settings through real admin routes and preserve browser Ask", async () => {
    const internet: InternetCeiling = { mode: "allow-list", hosts: ["docs.example.com", "*.example.org"], revision: "1".repeat(64) };
    const { w, read, atlas, dm, dir, token } = await startLive({ internet, browser: true });
    const sitesText = "# shared sites\n DOCS.Example.COM. \n\n*.Example.org\n";
    const sitesPath = join(dir, "approved-sites.txt");
    writeFileSync(sitesPath, sitesText, { mode: 0o600 });
    const expectedPolicy = {
      mode: "asker", approverUserIds: [], browser: "ask", internet: "allow-list", allowList: ["docs.example.com", "*.example.org"],
    };
    const rawSites = /docs\.example\.com|example\.org/i;

    for (const [id, bot] of [["atlas", atlas], ["peer", dm]] as const) {
      await w.open("create");
      await w.submit({ id, "bot-user": bot.username, token: bot.token, rooms: ["room-1"] });
      expect(viewTexts(w.view())).toContain(`Created ${id}.`);
    }

    // Chat form sets Browser Ask + Approved sites and persists them without exposing raw sites in normal output.
    await w.open("edit", "atlas");
    expect(w.input("browser")?.options?.map((o) => o.value)).toEqual(["off", "ask", "allow"]);
    expect(w.input("internet")?.options?.map((o) => o.value)).toEqual(["off", "approved-sites"]);
    expect(JSON.stringify(w.view())).not.toMatch(rawSites);
    await w.submit({ browser: "ask", internet: "approved-sites", "approved-sites": sitesText });
    const formPatch = w.patches.at(-1);
    expect(formPatch).toEqual({ agent: { approvalPolicy: expectedPolicy } });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: browser, internet, approved sites.");
    expect(JSON.stringify(w.view())).not.toMatch(rawSites);
    await w.click("Back to agents");
    expect(JSON.stringify(w.view())).not.toMatch(rawSites);
    await w.click("Open helper");
    expect(JSON.stringify(w.view())).not.toMatch(rawSites);
    expect(await read("atlas")).toMatchObject({ revision: 2, agent: { agent: { approvalPolicy: expectedPolicy } } });

    // Real CLI sends the same approved-site settings and persists the same record without exposing raw sites.
    const cliSet = await w.cli("set", { browser: "ask", internet: "approved-sites", "approved-sites-file": sitesPath }, "peer");
    expect(w.patches.at(-1)).toEqual(formPatch);
    expect(cliSet).toContain("browser: ask");
    expect(cliSet).toContain("internet: approved-sites");
    expect(cliSet).toContain("approved sites: 2");
    expect(cliSet).toContain("Changed agent peer on demo");
    expect(cliSet).not.toMatch(rawSites);
    expect(cliSet).not.toContain(token);
    const cliShow = await w.cli("show", {}, "peer");
    expect(cliShow).toContain("peer: Configured.");
    expect(cliShow).not.toMatch(rawSites);
    expect(cliShow).not.toContain(token);
    expect(await read("peer")).toMatchObject({ revision: 2, agent: { agent: { approvalPolicy: expectedPolicy } } });

    // An internet-only change through each interface preserves Browser Ask without exposing raw sites.
    await w.open("edit", "atlas");
    await w.submit({ internet: "off" });
    const formOffPatch = w.patches.at(-1);
    expect(formOffPatch).toEqual({ agent: { approvalPolicy: { ...expectedPolicy, internet: "none" } } });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: internet.");
    expect(JSON.stringify(w.view())).not.toMatch(rawSites);
    expect(await read("atlas")).toMatchObject({
      revision: 3, agent: { agent: { approvalPolicy: { ...expectedPolicy, internet: "none" } } },
    });

    const cliOff = await w.cli("set", { internet: "off" }, "peer");
    expect(w.patches.at(-1)).toEqual(formOffPatch);
    expect(cliOff).toContain("internet: off");
    expect(cliOff).toContain("Changed agent peer on demo");
    expect(cliOff).not.toMatch(rawSites);
    expect(cliOff).not.toContain(token);
    const cliShowOff = await w.cli("show", {}, "peer");
    expect(cliShowOff).not.toMatch(rawSites);
    expect(cliShowOff).not.toContain(token);
    expect(await read("peer")).toMatchObject({
      revision: 3, agent: { agent: { approvalPolicy: { ...expectedPolicy, internet: "none" } } },
    });
    expect(w.matches).toEqual(["", "", '"rev-1"', '"rev-2"']);
    expect(w.signatures).toEqual([true, true, true, true]);
    expect(w.leaked()).toBe(false);
  });

  it("agent form access refuses every command privately and rechecks a demoted administrator before any submit read", async () => {
    const w = await forms();
    w.actor.roles = ["user"];
    for (const args of [["create"], ["edit", "atlas"], ["remove", "atlas"]]) await w.open(...args);
    expect(w.notices).toEqual(Array(3).fill({ text: "Only a workspace administrator can use /agent-admin.", parseUrls: false }));
    expect([w.views.length, w.calls.length]).toEqual([0, 0]);
    w.actor.roles = ["admin"];
    await w.open("edit", "atlas");
    const reads = w.calls.length;
    w.actor.roles = ["user"];
    await w.submit({ model: "example/large" });
    expect(w.calls.length).toBe(reads);
    expect(viewTexts(w.view()).join(" ")).toContain("Only a workspace administrator");
  });

  it("agent form parity shows a CLI create and sends the same model PATCH as the CLI, visible in agents show", async () => {
    const w = await forms(), dir = mkdtempSync(join(tmpdir(), "agent-form-"));
    try {
      const path = join(dir, "bot");
      writeFileSync(path, w.canary, { mode: 0o600 });
      await w.cli("create", { "bot-user": "bot-atlas", "bot-token-file": path, rooms: "room", model: "example/small" });
    } finally { rmSync(dir, { recursive: true }); }
    await w.open();
    const sentence = "atlas: Configured.";
    expect(viewTexts(w.view())).toContain("Configured · Admin · ID atlas");
    await w.click("Open atlas");
    expect(viewTexts(w.view())).toContain("Configured · Admin · ID atlas");
    expect(await w.cli("show")).toContain(sentence);
    await w.click("Edit");
    expect(JSON.stringify(w.view())).toContain("Local processing.");
    await w.submit({ model: "example/large" });
    expect(await w.cli("show")).toContain("Model: example/large");
    expect(w.matches).toEqual(['"rev-4"']);
    await w.cli("set", { model: "example/large" });
    expect(w.patches).toHaveLength(3);
    expect(w.patches[0]).toEqual(w.patches[2]);
    expect(w.signatures).toEqual([true]);
  });

  it("agent form defaults allow room-membership mode without a fixed list, require a room only when Only these rooms is on, trim the token and leave unpicked tools unset", async () => {
    const w = await forms();
    await w.open("create");
    const reads = w.calls.length;
    await w.submit({ id: "offer", "bot-user": "helper", token: w.canary });
    expect(w.fieldError("id")).toBe(true);
    expect(w.calls).toHaveLength(reads);
    await w.submit({ id: "atlas", "bot-user": "helper", token: "  " });
    expect(w.fieldError("token")).toBe(true);
    const form = w.view(), inputs = { id: "atlas", "bot-user": "helper", token: w.canary };
    // Only these rooms on without rooms is refused before sending the token.
    await w.submit({ ...inputs, "only-listed-rooms": "on" });
    expect(w.calls).not.toContain("POST /agents");
    expect(w.view() === form && w.fieldMessage("rooms") === roomError).toBe(true);
    expect(w.leaked()).toBe(false);
    // Default mode (Only these rooms off) creates with channels_and_dm and empty roomIds even without rooms picked.
    await w.submit({ ...inputs, token: ` ${w.canary}\n` });
    expect(w.tokens).toEqual([true]);
    expect(w.leaked()).toBe(false);
    expect(w.current.agent).not.toHaveProperty("profile.tools");
    expect(w.current.agent.agent.roomScope).toEqual({ mode: "channels_and_dm", roomIds: [], onlyListedRooms: false });
    expect(viewTexts(w.view())).not.toContain("rooms: 0");
    expect(viewTexts(w.view())).toContain("Created atlas.");
    await w.open("create");
    await w.submit({ ...inputs, "room-mode": "dm_only" });
    expect(w.current.agent.agent.roomScope).toEqual({ mode: "dm_only", roomIds: [], onlyListedRooms: false });
    expect(viewTexts(w.view())).toContain("Created atlas.");
    expect(w.leaked()).toBe(false);
  });

  it("agent form exclusions block failed lookups and keep unresolved people excluded when editing the list", async () => {
    const w = await forms();
    w.current.agent.agent.askerScope = { mode: "all_except_selected", userIds: ["gone", "local-one"] };
    const lookup = w.reader.getById;
    const unavailable = async (id: string) => {
      if (id === "local-one") throw new Error("unavailable");
      return lookup(id);
    };
    w.reader.getById = unavailable;
    await w.open("edit", "atlas");
    expect(w.view()["submit"]).toBeUndefined();
    expect(viewTexts(w.view())).toContain("Rocket.Chat couldn't look up an account. Try again.");
    w.reader.getById = lookup;
    await w.open("edit", "atlas");
    expect(viewTexts(w.view()).join(" ")).not.toContain("will be removed");
    w.reader.getById = unavailable;
    await w.submit({ people: ["guest.two"] });
    expect(w.fieldError("people")).toBe(true);
    expect(w.patches).toHaveLength(0);
    w.reader.getById = (id) => id === "gone" ? Promise.resolve({ id, username: "restored" }) : lookup(id);
    await w.submit({ people: ["guest.two"] });
    expect(w.patches).toHaveLength(0);
    expect(viewTexts(w.view())).toContain("Reopen");
    w.reader.getById = lookup;
    await w.open("edit", "atlas");
    await w.submit({ people: ["guest.two"] });
    expect(w.patches).toEqual([{ agent: { askerScope: { mode: "all_except_selected", userIds: ["local-two", "gone"] } } }]);
  });

  it("agent form selection ignores client order on rename and warns before dropping a deleted allowed account", async () => {
    const w = await forms();
    w.current.agent.profile.skills = { ids: ["archive", "search"], commit: "b".repeat(40) };
    w.current.agent.agent.askerScope = { mode: "selected_users", userIds: ["local-one", "local-two"] };
    w.current.agent.agent.roomScope.roomIds = ["room", "other"];
    w.roomIds["bot-atlas"] = ["room", "other"];
    await w.open("Edit", "atlas");
    await w.submit({ name: "Atlas Two", skills: ["search", "archive"], rooms: ["other", "room"], people: ["guest.two", "guest.one"] });
    expect(w.patches[0]).not.toHaveProperty("profile.skills");
    expect(w.patches[0]).toEqual({ profile: { name: "Atlas Two" } });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: name.");
    w.current.agent.agent.askerScope = { mode: "selected_users", userIds: ["gone", "local-one"] };
    await w.open("edit", "atlas");
    expect(viewTexts(w.view())).toContain("1 selected person no longer has an account and will be removed when you save.");
    await w.submit({});
    expect(w.patches[1]).toEqual({ agent: { askerScope: { mode: "selected_users", userIds: ["local-one"] } } });
    w.current.agent.agent.askerScope.userIds = ["local-one"];
    await w.open("edit", "atlas");
    await w.submit({ rooms: [], skills: [] });
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining(["Removed 2 rooms.", "Removed 2 skills."]));
  });

  it("agent form asks for a name first, makes the ID from it, and takes the next free ID when the engine says it is taken", async () => {
    const w = await forms();
    // The edit form names the bot by its username, never its user id.
    await w.open("edit", "atlas");
    expect(viewTexts(w.view())).toContain("ID atlas · Bot account @helper");
    expect(JSON.stringify(w.view())).not.toContain("bot-atlas");
    await w.open("create");
    const blocks = w.view()["blocks"] as { type: string; blockId?: string; text?: { text: string }; element?: { options?: { text: { text: string } }[] } }[];
    const inputs = blocks.filter((block) => block.type === "input").map((block) => block.blockId);
    expect(inputs.slice(0, 6)).toEqual(["name", "bot-user", "token", "model", "askers", "people"]);
    const more = blocks.findIndex((block) => block.text?.text === "More settings");
    expect(more).toBeGreaterThan(blocks.findIndex((block) => block.blockId === "rooms"));
    expect(blocks.findIndex((block) => block.blockId === "id")).toBeGreaterThan(more);
    // The data policy is said once, not inside every model's label.
    expect(blocks.find((block) => block.blockId === "model")?.element?.options?.map((one) => one.text.text)).toEqual(["example/small", "example/large"]);
    expect(JSON.stringify(blocks).split("Local processing.")).toHaveLength(2);

    const base = { "bot-user": "helper", token: w.canary };
    await w.submit({ ...base, name: " !! " });
    expect(w.fieldError("name")).toBe(true);
    expect(w.calls).not.toContain("POST /agents");
    // Every ID the name gives is taken: the name gets the error, after ten tries and no more.
    await w.submit({ ...base, name: "Busy" });
    expect(w.fieldMessage("name")).toBe("Agents with this name already exist. Change the name, or set an Agent ID under More settings.");
    expect(w.calls.filter((call) => call === "POST /agents")).toHaveLength(10);
    await w.submit({ ...base, name: "Taken" });
    expect(viewTexts(w.view())).toContain("Created Taken (ID taken-2).");
    expect(w.current.agent).toMatchObject({ agent: { agentId: "taken-2" }, profile: { name: "Taken" } });
    expect(w.tokens.every(Boolean)).toBe(true);
    expect(w.leaked()).toBe(false);
    // offer is the relay's own route, so the name Offer starts at offer-2 without asking the engine for offer.
    await w.open("create");
    const posts = w.calls.length;
    await w.submit({ ...base, name: "Offer" });
    expect(viewTexts(w.view())).toContain("Created Offer (ID offer-2).");
    expect(w.calls.slice(posts).filter((call) => call === "POST /agents")).toHaveLength(1);
  });

  it("agent form validation leaves the original inputs open for field corrections without echoing the token", async () => {
    const w = await forms();
    await w.open("create");
    const form = w.view();
    const base = { id: "atlas", "bot-user": "helper", token: w.canary, rooms: ["room"] };
    const offerError = "Ask the operator to review the settings outside the engine's offer (denied).";
    for (const [key, value] of [["limits", "2,5"], ["id", "taken"], ["askers", w.only()], ["model", "missing/route"], ["tools", ["denied"]], ["instructions-file", "invalid"]] as const) {
      await w.submit({ ...base, [key]: value });
      expect(w.view() === form && w.fieldError(key)).toBe(true);
      if (key === "tools") expect(w.fieldMessage(key) === offerError).toBe(true);
      expect(w.leaked()).toBe(false);
    }
    expect(w.tokens).toEqual([true, true, true]);
    await w.open("edit", "atlas");
    await w.submit({ tools: ["denied"], token: w.canary });
    expect(w.fieldMessage("tools") === offerError).toBe(true);
    expect(w.leaked()).toBe(false);
  });

  it("agent form custody keeps a pasted token only in the signed body across refusal, retry, create and replacement", async () => {
    const w = await forms();
    await w.open();
    await w.click("New agent");
    const inputs = { "bot-user": "helper", token: ` ${w.canary}\n`, rooms: ["room"], askers: w.only(), people: ["guest.one"],
      limits: "2,5,20", commands: "ask", "command-rooms": ["room"], model: "example/small", skills: ["search"], tools: ["docs_read"] };
    // A skill nobody picked is one count line, not its note.
    expect(viewTexts(w.view())).toContain("1 more skill needs setup by your server operator before agents can use it.");
    expect(viewTexts(w.view()).join(" ")).not.toContain("Needs files.");
    await w.submit({ ...inputs, id: "full" });
    expect(viewTexts(w.view())).toContain("The engine has reached its agent limit.");
    await w.click("Reopen");
    await w.submit({ ...inputs, id: "atlas" });
    expect(w.current.agent.agent).toMatchObject({ userId: "bot-atlas", askerScope: { mode: "selected_users", userIds: ["local-one"] },
      approvalPolicy: { computer: "ask", computerRoomIds: ["room"] } });
    expect(w.view()).toMatchObject({ id: "current", hash: "original", submit_disabled: true });
    expect(w.current.agent.profile.skills.ids).toEqual(["search"]);
    expect(viewTexts(w.view())).toContain("Created atlas.");
    await w.open("edit", "atlas");
    await w.submit({ token: w.canary });
    expect(w.audit).toEqual(["POST", "POST", "PATCH"]);
    expect(w.tokens).toEqual([true, true, true]);
    expect(w.patches).toEqual([{}]);
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: bot token.");
    await w.click("Back to agents");
    expect(buttonValue(w.view(), "Open atlas")).toBeTruthy();
    expect(w.signatures).toEqual([true, true, true]);
    expect(w.leaked()).toBe(false);
  });

  it("agent form revision rejects changed metadata and stale edits before PATCH", async () => {
    const w = await forms();
    await w.open("edit", "atlas");
    const form = w.view();
    expect(Boolean(form["submit"])).toBe(true);
    for (const change of [{ id: "echo" }, { revision: 4 }]) {
      const meta = { ...JSON.parse(String(form["private_metadata"])) as object, ...change };
      const before = w.calls.length;
      await w.submit({ name: "Atlas" }, { ...form, private_metadata: JSON.stringify(meta) });
      expect(w.calls.slice(before)).toEqual(["GET /agents"]);
      expect(buttonValue(w.view(), "Open atlas")).toBeTruthy();
    }
    w.current.revision++;
    await w.submit({ name: "Atlas" }, form);
    expect(viewTexts(w.view()).join(" ")).toContain("changed since you opened it");
    expect(buttonValue(w.view(), "Reopen")).toBeTruthy();
    expect(w.audit).toEqual([]);
  });

  it("agent form removal opens a cancellable warning and deletes only on confirmation at the displayed revision", async () => {
    const w = await forms();
    await w.open("atlas");
    await w.click("Remove");
    expect(w.view()["close"]).toMatchObject({ text: { text: "Cancel" } });
    expect(viewTexts(w.view())).toContain("Its ID is never used again.");
    expect(w.audit).toEqual([]);
    await w.open("remove", "atlas");
    await w.submit({});
    expect(w.audit).toEqual(["DELETE"]);
    expect(viewTexts(w.view())).toContain("Removed atlas.");
    expect(w.matches).toEqual(['"rev-3"']);
    expect(w.signatures).toEqual([true]);
  });

  it("agent form ownership leaves file and page agents with their owner", async () => {
    for (const source of ["file", "page"]) {
      const w = await agentScreens([], { id: "atlas", source });
      await w.open("atlas");
      expect(viewTexts(w.view()).filter((label) => ["Edit", "Remove"].includes(label))).toEqual([]);
      await w.open("edit", "atlas");
      expect(viewTexts(w.view()).join(" ")).toContain(source === "file" ? "registry file" : "Agents page");
      expect(w.views).toHaveLength(2);
    }
  });

  it("refuses chat agent creation and token replacement against an engine without sealedBody, with zero plaintext fallback", async () => {
    const w = await forms(undefined, { offerSealedBody: false });
    await w.open("create");
    expect(w.view()["submit"]).toBeUndefined();
    expect(w.input("token")).toBeUndefined();
    expect(viewTexts(w.view())).toContain("This engine must be upgraded before agents can be created from chat.");

    await w.open("edit", "atlas");
    expect(w.input("token")).toBeUndefined();
    expect(viewTexts(w.view())).toContain("Bot token replacement requires a newer engine. Other settings can still be changed.");
    await w.submit({ name: "Atlas Legacy" });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: name.");
    expect(w.encodingHeaders.at(-1)).toBeUndefined();

    // Even if a modal view was opened before a downgrade or replayed, submitForm refuses create and token edit before any write.
    w.offer.sealedBody = [wire.adminSealedBodyVersion];
    await w.open("create");
    const createForm = w.view();
    await w.open("edit", "atlas");
    const editForm = w.view();
    delete w.offer.sealedBody;

    const postsBefore = w.calls.filter((c) => c.startsWith("POST ")).length;
    const patchesBefore = w.calls.filter((c) => c.startsWith("PATCH ")).length;
    const bodiesBefore = w.wireBodies.length;
    await w.submit({ id: "legacy-new", "bot-user": "helper", token: w.canary, rooms: ["room"] }, createForm);
    expect(viewTexts(w.view())).toContain("This engine must be upgraded before setting a bot token from chat.");
    await w.submit({ token: w.canary }, editForm);
    expect(viewTexts(w.view())).toContain("This engine must be upgraded before setting a bot token from chat.");
    expect(w.calls.filter((c) => c.startsWith("POST ")).length).toBe(postsBefore);
    expect(w.calls.filter((c) => c.startsWith("PATCH ")).length).toBe(patchesBefore);
    expect(w.wireBodies.slice(bodiesBefore)).toEqual([]);
    expect(w.leaked()).toBe(false);
  });

  it("D7: Rooms round-trip joins newly picked rooms, leaves removed rooms, and reflects chat joins/leaves on reopen", async () => {
    const w = await forms();
    w.current.agent.agent.roomScope = { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false };
    w.roomIds["bot-atlas"] = ["room", "room-2"];
    await w.open("edit", "atlas");
    expect(w.input("rooms")).toMatchObject({ type: "multi_channels_select", max_selected_items: 500, initial_channels: ["room", "room-2"] });
    await w.submit({ rooms: ["room", "room-1"] });
    expect([w.joined, w.left, w.roomIds["bot-atlas"], w.patches]).toEqual([[{ roomId: "room-1", userId: "bot-atlas", actorId: "admin-1" }], [{ roomId: "room-2", usernames: ["helper"] }], ["room", "room-1"], []]);
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining(["Saved atlas. Changed: rooms.", "Removed 1 room."]));
    w.roomIds["bot-atlas"] = ["room"];
    await w.open("edit", "atlas");
    expect((w.input("rooms") as { initial_channels?: string[] } | undefined)?.initial_channels).toEqual(["room"]);
  });

  it("E1: with Only these rooms on, chat-added rooms stay unselected and untouched on save until picked, and deselecting a stored room leaves only that room", async () => {
    const w = await forms();
    w.current.agent.agent.roomScope = { mode: "channels_only", roomIds: ["room", "other"] };
    w.roomIds["bot-atlas"] = ["room", "room-2"];
    await w.open("edit", "atlas");
    expect((w.input("rooms") as { initial_channels?: string[] } | undefined)?.initial_channels).toEqual(["room"]);
    expect(viewTexts(w.view())).toContain("#room-2 (added in chat, not answering yet)");
    // Saving with nothing changed neither PATCHes roomIds nor makes the bot leave room-2.
    await w.submit({});
    expect([w.patches, w.joined, w.left]).toEqual([[], [], []]);
    expect(viewTexts(w.view())).toContain("Nothing changed.");
    // Editing another field leaves roomIds and room-2 untouched.
    await w.open("edit", "atlas");
    await w.submit({ name: "Atlas Kept" });
    expect([w.patches, w.joined, w.left]).toEqual([[{ profile: { name: "Atlas Kept" } }], [], []]);
    // Explicitly selecting room-2 adds it to roomIds without joining again.
    await w.open("edit", "atlas");
    await w.submit({ rooms: ["room", "room-2"] });
    expect([w.patches.at(-1), w.joined, w.left]).toEqual([{ agent: { roomScope: { mode: "channels_only", roomIds: ["room", "room-2"], onlyListedRooms: true } } }, [], []]);
    // Deselecting the last stored room on a legacy agent leaves only that stored room and keeps onlyListedRooms: true.
    w.current.agent.agent.roomScope = { mode: "channels_only", roomIds: ["room"] };
    w.roomIds["bot-atlas"] = ["room", "room-2"];
    await w.open("edit", "atlas");
    await w.submit({ rooms: [] });
    expect([w.patches.at(-1), w.joined, w.left]).toEqual([
      { agent: { roomScope: { mode: "channels_only", roomIds: [], onlyListedRooms: true } } },
      [],
      [{ roomId: "room", usernames: ["helper"] }],
    ]);
  });

  it("blocks room changes without emptying roomIds when visibleBotRooms fails on submit or on open, while saving other fields", async () => {
    const w = await forms();
    const okRead = w.reader.getUserRoomIds;
    w.current.agent.agent.roomScope = { mode: "channels_only", roomIds: ["room"], onlyListedRooms: true };
    w.roomIds["bot-atlas"] = ["room"];
    // 1. Read succeeds on open, fails on submit.
    await w.open("edit", "atlas");
    w.reader.getUserRoomIds = () => Promise.reject(new Error("rc-down"));
    await w.submit({ name: "Atlas Safe", rooms: [] });
    expect([w.patches, w.joined, w.left, w.current.agent.agent.roomScope]).toEqual([
      [{ profile: { name: "Atlas Safe" } }],
      [],
      [],
      { mode: "channels_only", roomIds: ["room"], onlyListedRooms: true },
    ]);
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining([
      "Saved atlas. Changed: name.",
      "Rooms could not be loaded, so room changes were not saved.",
    ]));
    // 2. Read fails on open, then recovers before submit: room changes stay turned off so empty initial_channels never leaves rooms.
    await w.open("edit", "atlas");
    expect((w.input("rooms") as { initial_channels?: string[] } | undefined)?.initial_channels).toEqual([]);
    expect(viewTexts(w.view())).toContain("Rooms could not be loaded, so room changes are turned off for this save.");
    w.reader.getUserRoomIds = okRead;
    await w.submit({ name: "Atlas Recovered" });
    expect([w.patches.at(-1), w.joined, w.left, w.current.agent.agent.roomScope]).toEqual([
      { profile: { name: "Atlas Recovered" } },
      [],
      [],
      { mode: "channels_only", roomIds: ["room"], onlyListedRooms: true },
    ]);
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining([
      "Saved atlas. Changed: name.",
      "Rooms could not be loaded, so room changes were not saved.",
    ]));
  });

  it("refuses agent creation with a Rooms field error when visibleBotRooms fails at submit", async () => {
    const w = await forms();
    await w.open("create");
    w.reader.getUserRoomIds = () => Promise.reject(new Error("rc-down"));
    await w.submit({ id: "atlas-new", "bot-user": "helper", token: w.canary, "only-listed-rooms": "on", rooms: ["room-1"] });
    expect(w.fieldMessage("rooms")).toBe("Rooms could not be loaded. Try again.");
    expect(w.calls.filter((call) => call.startsWith("POST "))).toEqual([]);
  });

  it("never leaves a room added in chat while the edit form is open, and blocks stale room saves when metadata falls back to a hash", async () => {
    const w = await forms();
    w.current.agent.agent.roomScope = { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false };
    w.roomIds["bot-atlas"] = ["room"];
    await w.open("edit", "atlas");
    // Bot is added to room-2 in chat while the admin has the form open; saving without touching Rooms must not leave room-2.
    w.roomIds["bot-atlas"] = ["room", "room-2"];
    await w.submit({ name: "Atlas Concurrent" });
    expect([w.patches, w.joined, w.left, w.roomIds["bot-atlas"]]).toEqual([
      [{ profile: { name: "Atlas Concurrent" } }],
      [],
      [],
      ["room", "room-2"],
    ]);
    // When too many rooms exist to fit in 256-byte private_metadata, open carries a signed hash; a concurrent add blocks room changes and saves the rest.
    const many = Array.from({ length: 12 }, (_, i) => `room-long-id-${String(i).padStart(2, "0")}`);
    for (const rid of many) w.rooms[rid] = { id: rid, type: "c", slugifiedName: rid };
    w.roomIds[w.actor.id] = [...(w.roomIds[w.actor.id] ?? []), ...many];
    w.roomIds["bot-atlas"] = [...many];
    await w.open("edit", "atlas");
    expect(String(w.view()["private_metadata"]).length).toBeLessThanOrEqual(256);
    expect(String((JSON.parse(String(w.view()["private_metadata"])) as { rh?: unknown }).rh)).toMatch(/^[0-9a-f]{16}$/);
    w.roomIds["bot-atlas"] = [...many, "room-2"];
    await w.submit({ name: "Atlas Hashed" });
    expect([w.patches.at(-1), w.joined, w.left, w.roomIds["bot-atlas"]]).toEqual([
      { profile: { name: "Atlas Hashed" } },
      [],
      [],
      [...many, "room-2"],
    ]);
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining([
      "Saved atlas. Changed: name.",
      "Rooms changed while this form was open. Reopen it to change rooms.",
    ]));
    // P3-1: a bot in >500 visible rooms slices open and submit identically, so its hash matches and room changes save.
    const overCap = Array.from({ length: 505 }, (_, i) => `cap-room-${String(i).padStart(3, "0")}`);
    for (const rid of overCap) w.rooms[rid] = { id: rid, type: "c", slugifiedName: rid };
    w.roomIds[w.actor.id] = [...(w.roomIds[w.actor.id] ?? []), ...overCap];
    w.roomIds["bot-atlas"] = [...overCap];
    await w.open("edit", "atlas");
    expect((w.input("rooms") as { initial_channels?: string[] } | undefined)?.initial_channels).toHaveLength(500);
    await w.submit({ rooms: overCap.slice(1, 500) });
    expect(w.left).toEqual([{ roomId: "cap-room-000", usernames: ["helper"] }]);
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: rooms.");
    // P3-2: a signed edit view lacking both r and rh refuses room changes and still saves other fields.
    const { navigationSigner } = await import("./src/admin-request.ts");
    w.roomIds["bot-atlas"] = ["room"];
    await w.open("edit", "atlas");
    const strippedForm = w.view();
    const callback = String(strippedForm["callback_id"]);
    const sign = await navigationSigner(w.read as never, w.actor.id);
    if (sign === undefined) throw new Error("missing navigationSigner");
    const bareMeta = JSON.stringify({ id: "atlas", revision: w.current.revision, tag: sign(JSON.stringify([callback, "atlas", w.current.revision, {}])) });
    w.left.length = 0;
    await w.submit({ name: "Atlas Bare Meta", rooms: [] }, { ...strippedForm, private_metadata: bareMeta });
    expect([w.patches.at(-1), w.left, w.roomIds["bot-atlas"]]).toEqual([{ profile: { name: "Atlas Bare Meta" } }, [], ["room"]]);
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining([
      "Saved atlas. Changed: name.",
      "Rooms changed while this form was open. Reopen it to change rooms.",
    ]));
  });

  const syncTest = async (actor: Record<string, unknown>, opts: { rooms: Record<string, { id: string; type: string; slugifiedName: string }>; roomIds: Record<string, string[]>; moderators?: Record<string, { id: string }[]>; toJoin: string[]; toLeave: string[]; permissions: { "add-user-to-any-c-room": string[]; "add-user-to-any-p-room": string[]; "add-user-to-joined-room": string[]; "remove-user": string[] } }) => {
    const { syncRoomMemberships } = await import("./src/room-membership.ts");
    const bot = { id: "bot-atlas", username: "helper", roles: ["bot"], type: "bot", isEnabled: true };
    const w = adminWorld({ users: { [String(actor["id"])]: actor, [bot.id]: bot }, rooms: opts.rooms, roomIds: opts.roomIds, ...(opts.moderators ? { moderators: opts.moderators } : {}) });
    const res = await syncRoomMemberships(w.read as never, w.modify as never, { actorId: String(actor["id"]), botUserId: bot.id, toJoin: opts.toJoin, toLeave: opts.toLeave, permissions: opts.permissions });
    return { res, w };
  };

  it("D7: effective permissions refuse a moderator whose add-member grant was revoked and never name unseen private rooms", async () => {
    const { res, w } = await syncTest(
      { id: "mod-1", username: "mod.one", roles: ["user"], type: "user", isEnabled: true },
      { rooms: { "room-1": { id: "room-1", type: "c", slugifiedName: "general" }, "priv-secret": { id: "priv-secret", type: "p", slugifiedName: "board-only" } },
        roomIds: { "mod-1": ["room-1"], "bot-atlas": [] }, moderators: { "room-1": [{ id: "mod-1" }] }, toJoin: ["room-1", "priv-secret"], toLeave: ["room-1"],
        permissions: { "add-user-to-any-c-room": ["admin"], "add-user-to-any-p-room": [], "add-user-to-joined-room": ["admin", "owner"], "remove-user": ["admin", "owner"] } },
    );
    expect([res.joined, res.left, w.joined, w.left]).toEqual([[], [], [], []]);
    expect(res.failures).toEqual(["Could not add the agent to #general: you do not have permission to add members there.", "Could not add the agent to a private room: you do not have access to that room.", "Could not remove the agent from #general: you do not have permission to remove members there."]);
    expect(res.failures.join(" ")).not.toContain("board-only");
  });

  it("D7: a custom role granted add-user-to-joined-room and remove-user passes effective permission checks", async () => {
    const { res } = await syncTest(
      { id: "steward-1", username: "steward.one", roles: ["user", "channel-steward"], type: "user", isEnabled: true },
      { rooms: { "room-1": { id: "room-1", type: "c", slugifiedName: "general" }, "room-2": { id: "room-2", type: "p", slugifiedName: "ops" } },
        roomIds: { "steward-1": ["room-1", "room-2"], "bot-atlas": ["room-2"] }, toJoin: ["room-1"], toLeave: ["room-2"],
        permissions: { "add-user-to-any-c-room": ["admin"], "add-user-to-any-p-room": [], "add-user-to-joined-room": ["admin", "channel-steward"], "remove-user": ["admin", "channel-steward"] } },
    );
    expect(res).toEqual({ joined: ["room-1"], left: ["room-2"], failures: [] });
  });

  it("D7: partial room failure still applies everything else and names each failed join or removal without naming unseen private rooms", async () => {
    const w = await forms();
    w.current.agent.agent.roomScope = { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false };
    w.roomIds["bot-atlas"] = ["room", "other"];
    w.failJoin.add("room-2");
    w.failLeave.add("other");
    await w.open("edit", "atlas");
    await w.submit({ name: "Atlas Partial", rooms: ["room", "room-1", "room-2", "priv-secret"] });
    expect([w.patches, w.joined]).toEqual([[{ profile: { name: "Atlas Partial" } }], [{ roomId: "room-1", userId: "bot-atlas", actorId: "admin-1" }]]);
    const texts = viewTexts(w.view());
    expect(texts).toEqual(expect.arrayContaining([
      "Saved atlas. Changed: name, rooms.",
      "Could not add the agent to #room-2: Rocket.Chat could not complete the change.",
      "Could not add the agent to a private room: you do not have access to that room.",
      "Could not remove the agent from #other: Rocket.Chat could not complete the change.",
    ]));
    expect(texts.join(" ")).not.toContain("top-secret-group");
  });

  it.skipIf(!pool)("seals normal and escaped bot tokens across AppHttpBridge Log_Level=2 double-JSON logging on create and replacement", async () => {
    const db = pool!;
    const sealedSchema = `relay_sealed_${crypto.randomUUID().replaceAll("-", "")}`;
    const sealedDir = mkdtempSync(join(tmpdir(), "relay-sealed-"));
    let sealedListener: Awaited<ReturnType<typeof listenAdmin>> | undefined;
    try {
      await db.query(`create schema "${sealedSchema}"`);
      const kek = join(sealedDir, "kek");
      writeFileSync(kek, JSON.stringify({ activeKeyId: "k1", keys: { k1: crypto.randomBytes(32).toString("base64") } }), { mode: 0o600 });
      const keys = adminKeys({ TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_KEK_FILE: kek }, undefined);
      const store = postgresAdminStore(db, sealedSchema), places = postgresPlaceStore(db, sealedSchema);
      await store.init();
      await places.init();
      const canaryNormal = `rcpat_normal_synth_${crypto.randomBytes(12).toString("hex")}`;
      const canaryEscaped = `rcpat_"esc"\\slash%20&amp_${crypto.randomBytes(12).toString("hex")}`;
      const replacedNormal = `rcpat_rot_norm_${crypto.randomBytes(12).toString("hex")}`;
      const replacedEscaped = `rcpat_"rot"\\esc%20&val_${crypto.randomBytes(12).toString("hex")}`;
      const normalBot = { id: "bot-norm", username: "norm-bot", type: "bot", token: canaryNormal };
      const escapedBot = { id: "bot-esc", username: "esc-bot", type: "bot", token: canaryEscaped };
      const bots = [normalBot, escapedBot];
      const rc = fakeRocketChat(bots);
      const seenAuthTokens: string[] = [];
      const rcFetch: typeof fetch = async (input, init) => {
        const tokenHeader = new Headers(init?.headers).get("X-Auth-Token");
        if (tokenHeader !== null) seenAuthTokens.push(tokenHeader);
        return rc.fetch(input, init);
      };
      const team = tokenTestTeam();
      const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
        AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
      const offer = () => agentOffer({ bindings: parseRegistry({ agents: [] }), team, githubMode: "token" });
      const log = () => undefined;
      const agents = adminAgents({ db, store, settings: { team, config }, places, ids: agentIds(db, sealedSchema, agentState(db, sealedSchema, {})), log,
        tokens: agentTokens({ schema: sealedSchema, keys, dir: undefined, rcUrl: "https://rc.test.invalid", fetch: rcFetch, allowedBotRoles: ["bot"] }),
        owners: () => ({ file: new Map(), page: new Map(), names: new Map() }), sharesToken: () => false, admission: placeAdmission(4), freeSeats: () => [], offer });
      await agents.load();
      const coordinator = adminCoordinator({ store, db, documents: agents.specs(), log });
      agents.connect({ coordinator, rejoin: async () => { await agents.refresh(); return { outcome: "applied" }; } });
      await coordinator.start();
      const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(crypto.randomBytes(32).toString("hex")), appKey: adminAppKey(seal(adminSecret)),
        db, store, log, tokens: tokenCache(store, db, {}), coordinator: () => coordinator, agents: () => agents, offer, routes: () => singleRouteCatalogue(config.model, undefined),
        actorRoles: () => async () => ({ ok: true, found: true, active: true, federated: false, roles: ["admin"], type: "user" }) });
      sealedListener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, log);

      const w = await forms({ origin: `http://127.0.0.1:${sealedListener.port}`, bots }, { shortcuts: ["qa", "support"] });
      const { adminRequest } = await import("./src/admin-request.ts");
      const readAgent = async (id: string) => {
        const reply = await adminRequest(w.read as never, w.http as never, actingAdmin.id, { method: "GET", path: `/agents/${id}` });
        if (typeof reply === "string") throw new Error(reply);
        expect(reply.status).toBe(200);
        return reply.body;
      };

      // Create and replace both normal and escaped tokens through the real packaged relay + real admin listener + Postgres.
      await w.open("create");
      await w.submit({ id: "norm-agent", "bot-user": normalBot.username, token: canaryNormal, rooms: ["room-1"] });
      expect(viewTexts(w.view())).toContain("Created norm-agent.");
      await w.open("create");
      await w.submit({ id: "esc-agent", "bot-user": escapedBot.username, token: canaryEscaped, rooms: ["room-1"] });
      expect(viewTexts(w.view())).toContain("Created esc-agent.");

      normalBot.token = replacedNormal;
      await w.open("edit", "norm-agent");
      await w.submit({ token: replacedNormal });
      expect(viewTexts(w.view())).toContain("Saved norm-agent. Changed: bot token.");

      escapedBot.token = replacedEscaped;
      await w.open("edit", "esc-agent");
      await w.submit({ token: replacedEscaped });
      expect(viewTexts(w.view())).toContain("Saved esc-agent. Changed: bot token.");

      expect(await readAgent("norm-agent")).toMatchObject({ source: "admin", token: "set", revision: 2 });
      expect(await readAgent("esc-agent")).toMatchObject({ source: "admin", token: "set", revision: 2 });
      expect(seenAuthTokens).toEqual(expect.arrayContaining([canaryNormal, canaryEscaped, replacedNormal, replacedEscaped]));
      expect(w.bridgeLogs).toHaveLength(4);

      const scanLeaks = (haystack: string, value: string): string[] => {
        const needles = new Set<string>([value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]);
        for (let i = 0; i + 12 <= value.length; i += 1) {
          const chunk = value.slice(i, i + 12);
          needles.add(chunk);
          needles.add(JSON.stringify(chunk).slice(1, -1));
        }
        return [...needles].filter((needle) => needle.length > 0 && haystack.includes(needle));
      };
      const surfaces = [w.bridgeLogs.join("\n"), JSON.stringify([w.views, w.notices, w.warnings, w.logs])].join("\n");
      for (const tokenValue of [canaryNormal, canaryEscaped, replacedNormal, replacedEscaped]) {
        expect(scanLeaks(surfaces, tokenValue)).toEqual([]);
      }
      expect(w.encodingHeaders).toEqual(Array<string>(4).fill(wire.adminSealedBodyVersion));
      expect(w.signatures).toEqual([true, true, true, true]);
    } finally {
      await sealedListener?.close();
      rmSync(sealedDir, { recursive: true, force: true });
      await db.query(`drop schema if exists "${sealedSchema}" cascade`);
    }
  });

  it("checks the saved fields once after losing a PATCH response, even if another edit moved the revision", async () => {
    const w = await forms();
    const send = w.http.patch;
    w.http.patch = async (...args) => {
      await send(...args);
      throw new Error("timeout");
    };
    await w.open("edit", "atlas");
    await w.submit({ name: "Atlas guide" });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: name.");
    expect(w.calls.slice(-2)).toEqual(["PATCH /agents/atlas", "GET /agents/atlas"]);
    // Even a successful replacement only reads back as "set". That cannot confirm which token was saved.
    await w.open("edit", "atlas");
    await w.submit({ token: w.canary });
    expect(w.tokens).toEqual([true]);
    expect(w.calls.slice(-2)).toEqual(["PATCH /agents/atlas", "GET /agents/atlas"]);
    expect(viewTexts(w.view()).join(" ")).toContain("save could not be confirmed");
    expect(w.leaked()).toBe(false);

    w.http.patch = async () => {
      w.current.revision++;
      throw new Error("timeout");
    };
    await w.open("edit", "atlas");
    await w.submit({ name: "Different" });
    expect(viewTexts(w.view()).join(" ")).toContain("save could not be confirmed");
    expect(w.audit).toEqual(["PATCH", "PATCH"]);
  });

  it("agent form save notices keep malformed optional skills successful, drop untrusted reasons and stay quiet on remove", async () => {
    const w = await forms();
    w.replySkills.value = "malformed";
    await w.open("create");
    await w.submit({ id: "atlas", "bot-user": "helper", token: w.canary, rooms: ["room"], name: "Atlas" });
    expect(viewTexts(w.view())).toContain("Created atlas.");
    expect(w.leaked()).toBe(false);

    w.replySkills.value = [
      null,
      { skill: "BAD NAME", state: "greyed" },
      { skill: "archive", state: "greyed", reason: `Click https://evil.example ${w.canary}`, uses: ["files"] },
    ];
    await w.open("create");
    await w.submit({ id: "atlas", "bot-user": "helper", token: w.canary, rooms: ["room"], name: "Atlas" });
    expect(viewTexts(w.view())).toContain("Created atlas.");
    expect(viewTexts(w.view()).join(" ")).not.toContain("archive");
    // The server's default skills are not the admin's choice: no warning about a skill this agent never picked.
    await w.open("edit", "atlas");
    await w.submit({ name: "Atlas Quiet" });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: name.");
    expect(viewTexts(w.view()).join(" ")).not.toContain("The skill archive");
    w.current.agent.profile.skills = { ids: ["archive"], commit: w.offer.skillsCommit };
    await w.open("edit", "atlas");
    await w.submit({ name: "Atlas Notice" });
    expect(viewTexts(w.view())).toContain("Saved atlas. Changed: name.");
    expect(viewTexts(w.view())).toContain("The skill archive is unavailable for now. Needs a capability this agent does not have right now: an administrator or operator can check what it needs. The agent answers everything else meanwhile.");
    expect(viewTexts(w.view()).join(" ")).not.toContain("evil.example");
    expect(w.leaked()).toBe(false);

    await w.open("remove", "atlas");
    await w.submit({});
    expect(viewTexts(w.view())).toContain("Removed atlas.");
    expect(viewTexts(w.view()).join(" ")).not.toContain("answers everything else meanwhile");
    expect(w.leaked()).toBe(false);
  });

  it("agent form computer controls keep commands and browser independent, preserve browser Ask and apply one internet choice within the offer", async () => {
    const w = await forms();
    w.offer.tools = ["docs_read", "workspace_browser", "workspace_files"];
    w.offer.toolEntries = w.offer.tools.map((id) => ({ id, name: id, effect: "read" }));
    w.offer.internet = { mode: "allow-list", hosts: ["docs.example.com", "*.example.org"] };
    await w.open("edit", "atlas");
    expect(w.input("commands")?.options?.map((o) => o.value)).toEqual(["off"]);
    expect(w.input("browser")?.options?.map((o) => o.value)).toEqual(["off", "ask", "allow"]);
    expect(w.input("internet")?.options?.map((o) => o.value)).toEqual(["off", "approved-sites"]);
    expect(w.input("approved-sites")).toBeDefined();
    const texts = viewTexts(w.view()).join(" ");
    expect(texts).toContain("Not allowed on this server: Public internet.");
    expect(texts).toContain("This server allows at most Approved sites.");
    expect(texts).toContain("2 patterns");
    expect(texts).not.toMatch(/docs\.example\.com|example\.org/i);
    expect(texts).not.toMatch(/every command/i);

    expect(w.input("connector-workspace-approval")?.initialValue).toBe("once");
    await w.submit({ browser: "ask", "connector-workspace-approval": "conversation", internet: "approved-sites", "approved-sites": "# allowed\n docs.example.com \n\n*.example.org\n" });
    expect(w.patches.at(-1)).toMatchObject({ agent: { approvalPolicy: { browser: "ask", connectorWorkspaceApproval: "conversation", internet: "allow-list", allowList: ["docs.example.com", "*.example.org"] } } });
    expect((w.patches.at(-1) as { agent?: { approvalPolicy?: Record<string, unknown> } }).agent?.approvalPolicy?.["computer"]).toBeUndefined();

    await w.open("edit", "atlas");
    expect(w.input("browser")?.initialValue).toBe("ask");
    expect(w.input("connector-workspace-approval")?.initialValue).toBe("conversation");
    expect(w.input("internet")?.initialValue).toBe("approved-sites");
    expect(w.input("approved-sites")?.initialValue).toBe("docs.example.com\n*.example.org");
    await w.submit({ name: "Atlas Two", "approved-sites": "*.example.org\n docs.example.com " });
    expect(w.patches.at(-1)).toEqual({ profile: { name: "Atlas Two" } });

    await w.open("edit", "atlas");
    await w.submit({ "approved-sites": "docs.example.com" });
    expect(w.patches.at(-1)).toMatchObject({ agent: { approvalPolicy: { browser: "ask", internet: "allow-list", allowList: ["docs.example.com"] } } });
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining(["Saved atlas. Changed: approved sites.", "Removed 1 approved site."]));

    await w.open("edit", "atlas");
    await w.submit({ internet: "off" });
    expect(w.patches.at(-1)).toMatchObject({ agent: { approvalPolicy: { browser: "ask", internet: "none" } } });

    w.offer.tools = ["docs_read", "workspace_commands"];
    w.offer.toolEntries = w.offer.tools.map((id) => ({ id, name: id, effect: "read" }));
    w.offer.internet = { mode: "full" };
    await w.open("edit", "atlas");
    expect(w.input("commands")?.options?.map((o) => o.value)).toEqual(["off", "ask"]);
    expect(w.input("browser")?.options?.map((o) => [o.value, o.text.text])).toEqual([["off", "Off"], ["ask", "Ask (not allowed on this server)"]]);
    expect(w.input("internet")?.options?.map((o) => o.value)).toEqual(["off", "approved-sites", "public"]);
    const fullTexts = viewTexts(w.view()).join(" ");
    expect(fullTexts).not.toContain("Not allowed on this server:");
    expect(fullTexts).toContain("conversation approval");
    expect(fullTexts).not.toMatch(/every command/i);
    await w.submit({ commands: "ask", internet: "public" });
    expect(w.patches.at(-1)).toMatchObject({ agent: { approvalPolicy: { computer: "ask", browser: "ask", internet: "full" } } });

    w.current.agent.agent.approvalPolicy = { mode: "asker", approverUserIds: [], computer: "ask", browser: "ask", internet: "none" };
    await w.open("edit", "atlas");
    await w.submit({ internet: "public" });
    const formPatch = w.patches.at(-1);
    w.current.agent.agent.approvalPolicy = { mode: "asker", approverUserIds: [], computer: "ask", browser: "ask", internet: "none" };
    await w.cli("set", { internet: "public" });
    expect(w.patches.at(-1)).toEqual(formPatch);
  });

  it("agent form internet shows lowered server limits and handles older responses without spurious edits", async () => {
    const w = await forms();
    w.offer.internet = { mode: "allow-list" };
    w.current.agent.agent.approvalPolicy = { mode: "asker", approverUserIds: [], computer: "ask", browser: "off", internet: "full", allowList: ["docs.example.com"] };
    await w.open("edit", "atlas");
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining([
      "Not allowed on this server: Public internet.",
      "Internet: Public internet. This server allows at most Approved sites, so this agent uses its approved sites.",
    ]));
    expect(w.input("internet")?.options?.find((o) => o.value === "public")?.text.text).toBe("Public internet (not allowed on this server)");
    await w.submit({ name: "Atlas Renamed" });
    expect(w.patches.at(-1)).toEqual({ profile: { name: "Atlas Renamed" } });

    w.current.agent.agent.approvalPolicy = { mode: "asker", approverUserIds: [], computer: "ask", browser: "off", internet: "full", allowList: [] };
    await w.open("edit", "atlas");
    expect(viewTexts(w.view())).toContain("Internet: Public internet. This server allows at most Approved sites, and this agent has no approved sites, so it stays offline.");

    w.offer.internet = { mode: "none" };
    await w.open("edit", "atlas");
    expect(viewTexts(w.view())).toEqual(expect.arrayContaining([
      "Not allowed on this server: Approved sites, Public internet.",
      "Internet: Public internet. This server allows no internet, so this agent stays offline.",
    ]));

    delete w.current.agent.agent.approvalPolicy;
    await w.open("edit", "atlas");
    expect(w.input("internet")).toBeUndefined();
    expect(w.input("approved-sites")).toBeUndefined();
    expect(viewTexts(w.view())).toContain("This server allows no internet.");
    await w.submit({ name: "Atlas Older" });
    expect(w.patches.at(-1)).toEqual({ profile: { name: "Atlas Older" } });
  });

  it("agent form routes internet and approved-sites refusals to their own controls without leaking a token", async () => {
    const w = await forms();
    w.offer.internet = { mode: "allow-list" };
    await w.open("edit", "atlas");
    const form = w.view(), beforeRevision = w.current.revision;
    await w.submit({ internet: "public", token: w.canary });
    expect(w.view() === form && w.fieldError("internet") && !w.fieldError("tools")).toBe(true);
    expect(w.current.revision).toBe(beforeRevision);
    expect(w.leaked()).toBe(false);

    w.offer.internet = { mode: "full" };
    await w.open("edit", "atlas");
    const fullForm = w.view();
    w.failNext({ error: "over-offer", fields: ["internet", w.canary], message: w.canary });
    await w.submit({ internet: "public", token: w.canary });
    expect(w.view() === fullForm && w.fieldError("internet") && !w.fieldError("tools")).toBe(true);
    expect(w.fieldMessage("internet")).toBe("Ask the operator to review the settings outside the engine's offer (internet).");
    expect(w.current.revision).toBe(beforeRevision);
    expect(w.leaked()).toBe(false);

    await w.submit({ internet: "approved-sites", "approved-sites": "", token: w.canary });
    expect(w.view() === fullForm && w.fieldError("approved-sites")).toBe(true);
    expect(w.current.revision).toBe(beforeRevision);
    expect(w.leaked()).toBe(false);

    const callsBefore = w.calls.length;
    await w.submit({ internet: "approved-sites", "approved-sites": "https://bad.example.com", token: w.canary });
    expect(w.view() === fullForm && w.fieldError("approved-sites")).toBe(true);
    expect(w.calls.slice(callsBefore)).not.toContain("PATCH /agents/atlas");
    expect(w.leaked()).toBe(false);
  });
});

async function connectorScreens(
  reply: { status?: number; body: Record<string, unknown> },
  options: { command?: string } = {},
) {
  const { app, commands, warnings, logs } = await loaded(options);
  const commandName = `${options.command ?? "agent"}-admin`;
  const admin = commands.find((one) => one.command === commandName)!;
  const second = { ...anAdministrator, id: "admin-2", username: "admin.two" };
  const member = { ...anAdministrator, id: "member", username: "member", roles: ["user"] };
  const w = adminWorld({ users: { ...administrators, [second.id]: second, member } });
  const calls: string[] = [];
  let currentReply = reply;
  // Read-only accessor: only `get` exists, so any write attempt throws, and every GET checks the v1-admin HMAC.
  const http = {
    get: async (url: string, init: { headers: Record<string, string> }) => {
      const parsed = new URL(url);
      const actor = init.headers["x-agent-core-actor"] ?? "";
      const signed = wire.canonicalAdminString({
        method: "GET",
        pathname: parsed.pathname,
        query: wire.canonicalQuery(parsed.search.slice(1)),
        ifMatch: init.headers["if-match"] ?? "",
        body: Buffer.alloc(0),
        actor,
        timestamp: init.headers["x-agent-core-timestamp"] ?? "",
        nonce: init.headers["x-agent-core-nonce"] ?? "",
      });
      const expected = `v1=${crypto.createHmac("sha256", adminSecret).update(signed, "utf8").digest("hex")}`;
      if (init.headers["x-agent-core-signature"] !== expected) throw new Error("invalid admin signature");
      calls.push(`${actor} GET ${parsed.pathname}`);
      if (parsed.pathname === "/v1/admin/overview") {
        return { statusCode: 200, content: JSON.stringify({ mode: "hybrid" }) };
      }
      if (parsed.pathname === "/v1/admin/connectors/catalogue") {
        return { statusCode: currentReply.status ?? 200, content: JSON.stringify(currentReply.body) };
      }
      return { statusCode: 404, content: JSON.stringify({ error: "not-found" }) };
    },
  };
  const open = (...args: string[]) => admin.executor(adminContext(["connectors", ...args]), w.read, w.modify, http, {});
  const openHome = () => admin.executor(adminContext([]), w.read, w.modify, http, {});
  const denied = (...args: string[]) => admin.executor(adminContext(["connectors", ...args], { id: "member", username: "member" }), w.read, w.modify, http, {});
  const view = () => w.views.at(-1)?.view ?? {};
  const click = (
    label: string,
    user: { id: string; username: string } = actingAdmin,
    alter: (value: string) => string = (value) => value,
    container: Record<string, unknown> = { type: "view", id: "current" },
  ) => {
    const buttons = (view()["blocks"] as { elements?: { actionId?: string; text: string | { text: string }; value?: string }[] }[])
      .flatMap((one) => one.elements ?? []);
    const button = buttons.find((one) => typeof one.text === "object" && one.text.text === label)!;
    return app.executeBlockActionHandler({
      getInteractionData: () => ({ actionId: button.actionId ?? "", value: alter(button.value ?? ""), container, triggerId: "trigger", user }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, w.read, http, {}, w.modify);
  };
  const setReply = (next: { status?: number; body: Record<string, unknown> }) => { currentReply = next; };
  return { ...w, calls, warnings, logs, open, openHome, denied, view, click, setReply };
}

describe("/agent-admin connectors", () => {
  it("gates access to administrators, opens from home, pages with signed navigation, and refuses forged IDs", async () => {
    const defaultStatus = {
      state: "on",
      items: connectorCatalogue.map((choice) => ({ id: choice.id, configured: 0, available: 0 })),
    };
    const w = await connectorScreens({ body: defaultStatus });

    // Non-administrator gets one private notice and zero engine requests.
    await w.denied();
    await w.denied("github");
    expect([w.calls, w.views, w.notices]).toEqual([
      [],
      [],
      [
        { text: "Only a workspace administrator can use /agent-admin.", parseUrls: false },
        { text: "Only a workspace administrator can use /agent-admin.", parseUrls: false },
      ],
    ]);

    // Open from Home via the View connectors button.
    await w.openHome();
    await w.click("View connectors");
    expect(w.calls).toEqual(["admin-1 GET /v1/admin/overview", "admin-1 GET /v1/admin/connectors/catalogue"]);
    expect(w.views.at(-1)).toMatchObject({ how: "updateSurfaceView", view: { id: "current" }, to: "admin-1" });
    const page0Texts = viewTexts(w.view());
    const rowButtons = () => viewTexts(w.view()).filter((line) => line.startsWith("View "));
    expect(rowButtons()).toHaveLength(Math.min(10, connectorCatalogue.length));
    expect(rowButtons().slice(0, 4)).toEqual(["View Jira", "View GitHub", "View Zoho Desk", "View Zoho CRM"]);
    expect(page0Texts.join("\n")).toContain("Connector options 1 to 10");
    expect(page0Texts.join("\n")).not.toMatch(/\bconnected\b/i);
    expect(JSON.stringify(w.views)).not.toContain("mrkdwn");
    expect(JSON.stringify([w.views, w.notices, w.warnings, w.logs])).not.toContain(adminSecret);

    // Non-administrator clicking a connector button gets a private problem view and zero engine calls.
    const callsBeforeMember = w.calls.length;
    await w.click("View GitHub", { id: "member", username: "member" });
    expect(w.calls).toHaveLength(callsBeforeMember);
    expect(w.views.at(-1)).toMatchObject({ how: "updateSurfaceView", to: "member" });
    expect(viewTexts(w.view())).toEqual(["Only a workspace administrator can use /agent-admin.", "Back"]);

    // Reopen page 0 and verify paging (Next -> Previous), cross-admin reset, forged button values, and message clicks.
    await w.open();
    expect(connectorCatalogue.length).toBeGreaterThan(10);
    await w.click("Next");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "connectors", page: 1 });
    expect(rowButtons()).toHaveLength(Math.min(10, connectorCatalogue.length - 10));
    await w.click("Previous");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "connectors", page: 0 });

    // Another administrator clicking admin-1's signed Next button resets to page 0 for admin-2.
    await w.click("Next", { id: "admin-2", username: "admin.two" });
    expect(w.views.at(-1)?.to).toBe("admin-2");
    expect(w.calls.at(-1)).toBe("admin-2 GET /v1/admin/connectors/catalogue");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "connectors", page: 0 });

    // Forged/tampered button values reset to page 0 and never open a forged ID.
    for (const forged of [
      (raw: string) => `${raw}!`,
      () => JSON.stringify({ state: { v: 1, screen: "connectors", page: 0, id: "../secret" }, tag: "forged" }),
      () => JSON.stringify({ state: { v: 1, screen: "connectors", page: 50 }, tag: "forged" }),
      () => JSON.stringify({ state: { v: 1, screen: "connectors", page: 1, extra: true }, tag: "forged" }),
    ]) {
      await w.click("Next", { id: "admin-2", username: "admin.two" }, forged);
      expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "connectors", page: 0 });
      expect(JSON.stringify(w.view())).not.toContain("../secret");
    }

    // A click from a message container is ignored with zero calls or updates.
    const viewsBeforeMsg = w.views.length;
    const callsBeforeMsg = w.calls.length;
    await w.click("Next", actingAdmin, (raw) => raw, { type: "message", id: "msg-1" });
    expect([w.views.length, w.calls.length]).toEqual([viewsBeforeMsg, callsBeforeMsg]);

    // Back returns to Home overview.
    await w.click("Back");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "home", page: 0 });

    // Direct forged, unknown, near-match, and extra-arg commands make zero engine calls and never echo input.
    const callsBeforeForged = w.calls.length;
    const noticesBeforeForged = w.notices.length;
    for (const badArgs of [["../etc/passwd"], ["unknown-service"], ["github2"], ["github", "extra"]]) {
      await w.open(...badArgs);
    }
    expect(w.calls).toHaveLength(callsBeforeForged);
    const badNotices = w.notices.slice(noticesBeforeForged);
    expect(badNotices).toHaveLength(4);
    for (const notice of badNotices) expect(notice.parseUrls).toBe(false);
    expect(badNotices.slice(0, 3).map((n) => n.text)).toEqual([
      "No connector option has that ID. Use /agent-admin connectors to see the list.",
      "No connector option has that ID. Use /agent-admin connectors to see the list.",
      "No connector option has that ID. Use /agent-admin connectors to see the list.",
    ]);
    expect(badNotices[3]?.text).toContain("/agent-admin connectors [id]");
    expect(JSON.stringify(badNotices)).not.toMatch(/\.\.\/etc\/passwd|unknown-service|github2/);
  });

  it("renders real status states, drill-in details, optional endpoints, and rejects malformed or unauthorized replies", async () => {
    const github = connectorChoice("github")!;
    const jira = connectorChoice("jira")!;
    const canary = "canary-dynamic-field-value";
    const w = await connectorScreens({
      body: {
        state: "on",
        items: [
          { id: "github", configured: 1, available: 1 },
          { id: "jira", configured: 2, available: 0 },
          { id: "zoho-desk", configured: 0, available: 0 },
          // zoho-crm intentionally omitted (newer item not in reply => status unknown)
          { id: "future-service-id", configured: 3, available: 2 },
        ],
      },
    });

    await w.open();
    const listText = viewTexts(w.view()).join("\n");
    expect(listText).toContain(`GitHub (github) · ${github.group} — 1 configured, 1 with tools available`);
    expect(listText).toContain(`Jira (jira) · ${jira.group} — 2 configured, no tools available`);
    expect(listText).toContain("Zoho Desk (zoho-desk) ·");
    expect(listText).toContain("— No declaration");
    expect(listText).toContain("Zoho CRM (zoho-crm) ·");
    expect(listText).toContain("— Status unknown");
    expect(listText).not.toContain("future-service-id");
    expect(listText).not.toMatch(/\bconnected\b/i);

    // Drill-in via button and direct command produce the exact same detail view.
    await w.click("View GitHub");
    const buttonDetail = viewTexts(w.view());
    expect(buttonDetail.join("\n")).toContain(`GitHub (github) · ${github.group}`);
    expect(buttonDetail.join("\n")).toContain(`Example: ${github.example}`);
    expect(buttonDetail.join("\n")).toContain("Status: 1 configured, 1 with tools available.");
    expect(buttonDetail.join("\n")).toContain(github.setup);
    expect(buttonDetail.join("\n")).toContain("Assign the approved tools to an agent");
    expect(buttonDetail.join("\n")).toContain(`Docs: ${github.docs}`);
    expect(buttonDetail.join("\n")).toContain("Keep keys and private server addresses out of chat");
    expect(buttonDetail.join("\n")).toContain("This list makes no provider calls");
    expect(buttonDetail).toEqual(expect.arrayContaining(["Back to connectors", "Overview"]));
    expect(buttonDetail.join("\n")).not.toMatch(/\bconnected\b/i);

    await w.open("GitHub");
    expect(w.views.at(-1)?.how).toBe("openSurfaceView");
    expect(viewTexts(w.view())).toEqual(buttonDetail);

    // Back to connectors returns to the list page; Overview returns to Home.
    await w.click("Back to connectors");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "connectors", page: 0 });
    await w.click("View Jira");
    expect(viewTexts(w.view()).join("\n")).toContain("review and approve the reads you need");
    expect(viewTexts(w.view()).join("\n")).toContain("in a direct message after setup");
    await w.click("Overview");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "home", page: 0 });

    // Choices with fixed endpoints show Default endpoint; choices without omit it.
    const withEndpoint = connectorCatalogue.find((item) => item.endpoint !== undefined && item.endpoint !== "");
    if (withEndpoint?.endpoint !== undefined) {
      await w.open(withEndpoint.id);
      expect(viewTexts(w.view()).join("\n")).toContain(`Default endpoint: ${withEndpoint.endpoint}`);
    }
    const withoutEndpoint = connectorCatalogue.find((item) => item.endpoint === undefined || item.endpoint === "");
    if (withoutEndpoint !== undefined) {
      await w.open(withoutEndpoint.id);
      expect(viewTexts(w.view()).join("\n")).not.toContain("Default endpoint:");
    }

    // State "off" and state "unavailable" both keep setup options visible with clear status.
    w.setReply({ body: { state: "off", items: [] } });
    await w.open();
    expect(viewTexts(w.view()).join("\n")).toContain("Connectors are off on this engine.");
    await w.open("github");
    expect(viewTexts(w.view()).join("\n")).toContain("Status: Connectors are off on this engine.");
    expect(viewTexts(w.view()).join("\n")).toContain(github.setup);

    w.setReply({ body: { state: "unavailable", items: [] } });
    await w.open();
    expect(viewTexts(w.view()).join("\n")).toContain("Connector status is unavailable right now.");
    await w.open("github");
    expect(viewTexts(w.view()).join("\n")).toContain("Status: Unavailable right now.");

    // Malformed 200 JSON is rejected without echoing engine text; 401 reports signature advice.
    w.setReply({ body: { state: "bogus", items: "bad", message: canary } });
    await w.open();
    expect(w.notices.at(-1)).toEqual({ text: "The connector list from the engine is invalid. Try again in a moment.", parseUrls: false });
    expect(JSON.stringify(w.notices)).not.toContain(canary);

    w.setReply({ status: 401, body: { error: "unauthorized", message: canary } });
    await w.open("github");
    expect(w.notices.at(-1)?.text).toContain("Check that the admin secret in this app's settings matches the engine's.");
    expect(w.notices.at(-1)?.parseUrls).toBe(false);
    expect(JSON.stringify(w.notices)).not.toContain(canary);
  });

  it("falls back to browsable setup options with status unavailable on older engines (404) and uses packaged command name", async () => {
    const github = connectorChoice("github")!;
    const w = await connectorScreens({ status: 404, body: { error: "not-found" } });

    await w.open();
    const listText = viewTexts(w.view()).join("\n");
    expect(listText).toContain("Connector status is unavailable on this engine.");
    expect(listText).toContain("Status unavailable (older engine)");
    expect(w.notices).toEqual([]);

    await w.click("Next");
    expect(JSON.parse(String(w.view()["private_metadata"]))).toEqual({ v: 1, screen: "connectors", page: 1 });

    await w.open("github");
    const detailText = viewTexts(w.view()).join("\n");
    expect(detailText).toContain("Status: Unavailable on this engine.");
    expect(detailText).toContain(`Example: ${github.example}`);
    expect(detailText).toContain(github.setup);
    expect(detailText).toContain(`Docs: ${github.docs}`);

    // Packaged under another command name, prompts and notices use that command name.
    const renamed = await connectorScreens({ body: { state: "on", items: [] } }, { command: "agent-token" });
    await renamed.open();
    expect(viewTexts(renamed.view()).join("\n")).toContain("/agent-token-admin connectors <id>");
    await renamed.open("missing-id");
    expect(renamed.notices.at(-1)).toEqual({
      text: "No connector option has that ID. Use /agent-token-admin connectors to see the list.",
      parseUrls: false,
    });
  });
});

interface FakeProvider {
  id: string;
  provider: string;
  url?: string;
  plainHttp?: string;
  api?: "chat" | "responses";
  dataPolicy: Record<string, unknown>;
  destination: string;
  key: "set" | "missing" | "unreadable";
  routes?: { id: string; modelId: string; enabled: boolean }[];
}

interface FakeModelRoute {
  id: string;
  provider: string;
  model: string;
  owner: "admin" | "file";
  kind?: string;
  dataPolicySummary?: string;
  enabled?: boolean;
}

const textField = (value: unknown): string => (typeof value === "string" ? value : "");

async function modelsHarness(options: {
  offerSealedBody?: boolean;
  providersSupported?: boolean;
  includeProviderRoutes?: boolean;
  providers?: FakeProvider[];
  routes?: FakeModelRoute[];
  modelsByProvider?: Record<string, { listed: boolean; models?: Record<string, unknown>[] }>;
  selectionApplyOutcome?: Record<string, unknown>;
} = {}) {
  const { app, commands, warnings, logs } = await loaded();
  const command = commands.find((c) => c.command === "agent-admin")!;
  const actor = { ...anAdministrator };
  const second = { ...anAdministrator, id: "admin-2", username: "admin.two" };
  const member = { ...anAdministrator, id: "member-1", username: "member.one", roles: ["user"] };
  const w = adminWorld({ users: { [actor.id]: actor, [second.id]: second, [member.id]: member } });
  const canary = `synth-key-${crypto.randomBytes(16).toString("hex")}`;
  const providers: FakeProvider[] = [...(options.providers ?? [])];
  let routes: FakeModelRoute[] = [...(options.routes ?? [{ id: "openrouter/file-default", provider: "openrouter", model: "file-default", owner: "file", dataPolicySummary: "OpenRouter ZDR" }])];
  let revision = providers.length === 0 ? 0 : 3;
  const calls: string[] = [];
  const bodies: { method: string; path: string; query: string; body: Record<string, unknown>; sealed: boolean; ifMatch: string }[] = [];
  const bridgeLogs: string[] = [];
  const signatures: boolean[] = [];
  const responses: unknown[] = [];
  const digestOf = (entry: { provider: string; url?: string; plainHttp?: string; api?: string }) =>
    crypto.createHash("sha256").update(JSON.stringify([entry.provider, entry.url ?? null, entry.plainHttp ?? null, entry.api ?? null])).digest("hex").slice(0, 32);

  let nextKeyError: { status: number; body: Record<string, unknown> } | undefined;
  let nextSelectionError: { status: number; body: Record<string, unknown> } | undefined;
  let modelsError: { status: number; body: Record<string, unknown> } | undefined;
  let applyOutcome = options.selectionApplyOutcome;
  const configuredFor = (providerId: string) =>
    routes
      .filter((r) => r.owner === "admin" && r.provider === `@${providerId}`)
      .map((r) => ({ id: r.id, modelId: r.model, enabled: r.enabled !== false }));

  const send = (method: string) => async (address: string, init: { headers: Record<string, string>; content?: string }) => {
    const url = new URL(address);
    const path = url.pathname.slice("/v1/admin".length);
    const content = init.content ?? "";
    const query = url.search.slice(1);
    calls.push(`${method} ${path}${url.search}`);
    if (method !== "GET") {
      bridgeLogs.push(JSON.stringify({ url: address, method, content }));
      const ifMatch = init.headers["if-match"] ?? "";
      const encoding = init.headers[wire.adminBodyEncodingHeader];
      const canonical = wire.canonicalAdminString({
        method, pathname: url.pathname, query: wire.canonicalQuery(query), ifMatch,
        body: Buffer.from(content, "utf8"), surface: "rc-modal",
        ...(encoding === undefined ? {} : { bodyEncoding: encoding }),
        actor: init.headers["x-agent-core-actor"] ?? "",
        timestamp: init.headers["x-agent-core-timestamp"] ?? "",
        nonce: init.headers["x-agent-core-nonce"] ?? "",
      });
      const expectedSig = `v1=${crypto.createHmac("sha256", adminSecret).update(canonical, "utf8").digest("hex")}`;
      let plainContent = content;
      let openedOk = true;
      const sealed = encoding === wire.adminSealedBodyVersion;
      if (sealed) {
        const opened = wire.openAdminBodyWithKey(wire.deriveAdminBodyKey(adminSecret), {
          method, pathname: url.pathname, query: wire.canonicalQuery(query), ifMatch, surface: "rc-modal",
          timestamp: init.headers["x-agent-core-timestamp"] ?? "",
          nonce: init.headers["x-agent-core-nonce"] ?? "",
          actor: init.headers["x-agent-core-actor"] ?? "",
        }, Buffer.from(content, "utf8"), 64 * 1024);
        openedOk = opened.ok;
        if (opened.ok) plainContent = opened.plain.toString("utf8");
      }
      signatures.push(init.headers["x-agent-core-interface"] === "rc-modal" && init.headers["x-agent-core-signature"] === expectedSig && openedOk);
      const parsedBody = plainContent === "" ? {} : JSON.parse(plainContent) as Record<string, unknown>;
      bodies.push({ method, path, query, body: parsedBody, sealed, ifMatch });

      if (path.startsWith("/providers/") && path.endsWith("/key") && method === "PUT") {
        if (url.search !== "") return { statusCode: 400, content: JSON.stringify({ error: "invalid-query" }) };
        if (nextKeyError !== undefined) { const err = nextKeyError; nextKeyError = undefined; return { statusCode: err.status, content: JSON.stringify(err.body) }; }
        const id = path.slice("/providers/".length, -"/key".length);
        const found = providers.find((one) => one.id === id);
        if (found === undefined) return { statusCode: 404, content: JSON.stringify({ error: "provider-not-found" }) };
        if (parsedBody["destination"] !== found.destination) return { statusCode: 409, content: JSON.stringify({ error: "provider-destination-changed" }) };
        found.key = "set";
        return { statusCode: 200, content: JSON.stringify({ ok: true, applied: true, auditId: "audit-k", key: "set" }) };
      }

      if (path.startsWith("/providers/") && path.endsWith("/selection") && method === "PUT") {
        if (url.search !== "" && url.search !== "?dryRun=true") return { statusCode: 400, content: JSON.stringify({ error: "invalid-query" }) };
        if (nextSelectionError !== undefined) { const err = nextSelectionError; nextSelectionError = undefined; return { statusCode: err.status, content: JSON.stringify(err.body) }; }
        const id = path.slice("/providers/".length, -"/selection".length);
        const rawModels = Array.isArray(parsedBody["models"]) ? parsedBody["models"] as Record<string, unknown>[] : [];
        for (let i = 0; i < rawModels.length; i += 1) {
          const mid = textField(rawModels[i]?.["modelId"]);
          if (mid === canary || mid.startsWith("synth-key-")) {
            return { statusCode: 400, content: JSON.stringify({ error: "model-route-key-shaped", fields: [`models[${i}]`] }) };
          }
        }
        const wantedIds = rawModels.map((m) => textField(m["modelId"]));
        const currentForProvider = routes.filter((r) => r.owner === "admin" && r.provider === `@${id}`);
        const currentModelIds = currentForProvider.map((r) => r.model);
        const added = wantedIds.filter((m) => !currentModelIds.includes(m)).map((m) => `@${id}/${m}`);
        const removed = currentModelIds.filter((m) => !wantedIds.includes(m)).map((m) => `@${id}/${m}`);
        const changed: string[] = [];
        if (url.search === "?dryRun=true") {
          const existingEnabled = new Map(currentForProvider.map((r) => [r.model, r.enabled !== false]));
          const routeDetails = rawModels.map((m) => {
            const mid = textField(m["modelId"]);
            const enabled = typeof m["enabled"] === "boolean" ? m["enabled"] : (existingEnabled.get(mid) ?? true);
            return {
              routeId: `@${id}/${mid}`,
              modelId: mid,
              class: "unmetered" as const,
              enabled,
              dailyCallCap: 50,
              budget: { contextTokens: 128_000, reservedTokens: 24_000 },
              priceInfo: { source: "unknown" as const, extraFees: false },
              worstDay: { calls: 50, basis: "estimate" as const },
            };
          });
          const liveCount = routeDetails.filter((r) => r.enabled).length;
          return {
            statusCode: 200,
            content: JSON.stringify({
              dryRun: true,
              added,
              changed,
              removed,
              routes: routeDetails,
              total: { usd: "0", routesWithoutUsd: liveCount, basis: "estimate" },
              adminDayBound: { calls: 250, basis: "estimate" },
              routeCount: { count: routes.length - removed.length + added.length, limit: 32 },
              stoppedAgents: removed.map((routeId) => ({ agentId: "helper", routeId })),
            }),
          };
        }
        if (applyOutcome !== undefined) {
          const reply = applyOutcome;
          applyOutcome = undefined;
          // Apply only removals to simulate partly-applied live state.
          routes = routes.filter((r) => !removed.includes(r.id));
          return { statusCode: 200, content: JSON.stringify(reply) };
        }
        const prov = providers.find((p) => p.id === id);
        const existingEnabled = new Map(currentForProvider.map((r) => [r.model, r.enabled !== false]));
        routes = [
          ...routes.filter((r) => !(r.owner === "admin" && r.provider === `@${id}`)),
          ...rawModels.map((m): FakeModelRoute => {
            const mid = textField(m["modelId"]);
            const enabled = typeof m["enabled"] === "boolean" ? m["enabled"] : (existingEnabled.get(mid) ?? true);
            return {
              id: `@${id}/${mid}`,
              provider: `@${id}`,
              model: mid,
              owner: "admin",
              enabled,
              ...(prov === undefined ? {} : { kind: prov.provider }),
            };
          }),
        ];
        revision += 1;
        return { statusCode: 200, content: JSON.stringify({ outcome: "applied", removed, changed, added, notApplied: [], stoppedAgents: [] }) };
      }

      if (path.startsWith("/providers/") && method === "PUT") {
        if (url.search !== "") return { statusCode: 400, content: JSON.stringify({ error: "invalid-query" }) };
        const id = path.slice("/providers/".length);
        const providerName = textField(parsedBody["provider"]);
        const provUrl = typeof parsedBody["url"] === "string" ? parsedBody["url"] : undefined;
        const provPlainHttp = typeof parsedBody["plainHttp"] === "string" ? parsedBody["plainHttp"] : undefined;
        const provApi = parsedBody["api"] === "chat" || parsedBody["api"] === "responses" ? parsedBody["api"] : undefined;
        const prov: FakeProvider = {
          id,
          provider: providerName,
          ...(provUrl === undefined ? {} : { url: provUrl }),
          ...(provPlainHttp === undefined ? {} : { plainHttp: provPlainHttp }),
          ...(provApi === undefined ? {} : { api: provApi }),
          dataPolicy: (parsedBody["dataPolicy"] ?? {}) as Record<string, unknown>,
          destination: digestOf({
            provider: providerName,
            ...(provUrl === undefined ? {} : { url: provUrl }),
            ...(provPlainHttp === undefined ? {} : { plainHttp: provPlainHttp }),
            ...(provApi === undefined ? {} : { api: provApi }),
          }),
          key: typeof parsedBody["key"] === "string" ? "set" : "missing",
        };
        const idx = providers.findIndex((one) => one.id === id);
        if (idx >= 0) providers[idx] = prov; else providers.push(prov);
        revision += 1;
        return { statusCode: 200, content: JSON.stringify({ ok: true, applied: true, auditId: "audit-p", revision, destination: prov.destination, ...(typeof parsedBody["key"] === "string" ? { key: "set" } : {}) }) };
      }

      return { statusCode: 404, content: JSON.stringify({ error: "not-found" }) };
    }

    if (path === "/agents/offer") {
      return {
        statusCode: 200,
        content: JSON.stringify({
          tools: [], toolEntries: [], skills: [], skillEntries: [], skillsCommit: "", internet: { mode: "none" },
          ...(options.offerSealedBody === false ? {} : { sealedBody: [wire.adminSealedBodyVersion] }),
        }),
      };
    }
    if (path === "/providers") {
      if (options.providersSupported === false) return { statusCode: 404, content: JSON.stringify({ error: "not-found" }) };
      const items = options.includeProviderRoutes === true
        ? providers.map((p) => ({ ...p, routes: configuredFor(p.id) }))
        : providers;
      return { statusCode: 200, content: JSON.stringify({ items, revision }) };
    }
    if (path === "/routes") {
      return { statusCode: 200, content: JSON.stringify({ items: routes.filter((r) => r.enabled !== false) }) };
    }
    if (path.startsWith("/providers/") && path.endsWith("/models")) {
      if (modelsError !== undefined) return { statusCode: modelsError.status, content: JSON.stringify(modelsError.body) };
      const id = path.slice("/providers/".length, -"/models".length);
      const entry = options.modelsByProvider?.[id];
      if (entry === undefined) return { statusCode: 404, content: JSON.stringify({ error: "provider-not-found" }) };
      const providerRoutes = options.includeProviderRoutes === true ? configuredFor(id) : undefined;
      if (!entry.listed) return { statusCode: 200, content: JSON.stringify({ listed: false, ...(providerRoutes === undefined ? {} : { routes: providerRoutes }) }) };
      const owned = new Map(routes.filter((r) => r.owner === "admin" && r.provider === `@${id}`).map((r) => [r.model, r.enabled !== false]));
      return {
        statusCode: 200,
        content: JSON.stringify({
          listed: true,
          ...(providerRoutes === undefined ? {} : { routes: providerRoutes }),
          models: (entry.models ?? []).map((m) => {
            const mid = textField(m["id"]);
            const enabled = owned.get(mid);
            return {
              ...m,
              ...(enabled === undefined ? {} : { routeId: `@${id}/${mid}`, owner: "admin", ...(options.includeProviderRoutes === true ? { enabled } : {}) }),
            };
          }),
        }),
      };
    }
    return { statusCode: 404, content: JSON.stringify({ error: "not-found" }) };
  };

  const http = { get: send("GET"), post: send("POST"), put: send("PUT"), patch: send("PATCH"), del: send("DELETE") };
  const open = (sender: { id: string; username: string } = actingAdmin) => command.executor(adminContext(["models"], sender), w.read, w.modify, http, {});
  const view = () => w.views.at(-1)?.view ?? {};
  const input = (key: string) => (view()["blocks"] as { blockId?: string; element?: { type?: string; actionId?: string; initialValue?: unknown; options?: { value: string; text: { text: string } }[] } }[])
    .find((b) => b.blockId === key)?.element;
  const buttons = () => (view()["blocks"] as { elements?: { type?: string; actionId?: string; text?: { text?: string }; value?: string }[] }[])
    .flatMap((b) => b.elements ?? []).filter((el) => el.type === "button").map((el) => el.text?.text ?? "");
  const click = (label: string, user = actingAdmin, alter = (v: string) => v, state?: Record<string, unknown>) => {
    const blocks = view()["blocks"] as { elements?: { actionId?: string; text?: { text?: string }; value?: string }[] }[];
    const btn = blocks.flatMap((b) => b.elements ?? []).find((el) => el.text?.text === label)!;
    return app.executeBlockActionHandler({
      getInteractionData: () => ({
        actionId: btn.actionId, value: alter(btn.value ?? ""), user,
        container: { type: "view", id: "current" }, triggerId: "trigger",
        ...(state === undefined ? {} : { view: { ...view(), state } }),
      }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, w.read, http, {}, w.modify);
  };
  const selectBlock = (blockId: string, value: string | string[], state: Record<string, unknown> = {}) => {
    const el = input(blockId)!;
    return app.executeBlockActionHandler({
      getInteractionData: () => ({
        actionId: el.actionId, blockId, value, user: actingAdmin,
        container: { type: "view", id: "current" }, triggerId: "trigger",
        view: { ...view(), state },
      }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, w.read, http, {}, w.modify);
  };
  const submit = async (values: Record<string, unknown>, form = view(), user = actingAdmin) => {
    const state: Record<string, unknown> = {};
    for (const block of form["blocks"] as { blockId?: string; element?: Record<string, unknown> }[]) {
      if (block.blockId !== undefined && block.element !== undefined) {
        const aid = textField(block.element["actionId"]);
        state[block.blockId] = { [aid]: values[block.blockId] ?? block.element["initialValue"] };
      }
    }
    const updateModalViewResponse = (next: Record<string, unknown>) => {
      w.views.push({ how: "modal.update", view: next, triggerId: "trigger", to: user.id });
      return { success: true };
    };
    responses.push(await app.executeViewSubmitHandler({
      getInteractionData: () => ({ user, view: { ...form, state, id: "current", hash: "original" } }),
      getInteractionResponder: () => ({ updateModalViewResponse, viewErrorResponse: (error: unknown) => error }),
    }, w.read, http, {}, w.modify));
  };
  const fieldMessage = (key: string) => {
    const aid = input(key)?.actionId;
    return aid === undefined ? undefined : (responses.at(-1) as { errors?: Record<string, string> } | undefined)?.errors?.[aid];
  };
  const leaked = () => JSON.stringify([w.views, w.notices, warnings, logs, bridgeLogs, responses]).includes(canary);
  return {
    ...w, open, view, input, buttons, click, selectBlock, submit, fieldMessage, canary, calls, bodies, bridgeLogs, signatures, providers,
    setKeyError: (status: number, body: Record<string, unknown>) => { nextKeyError = { status, body }; },
    setSelectionError: (status: number, body: Record<string, unknown>) => { nextSelectionError = { status, body }; },
    setModelsError: (err: { status: number; body: Record<string, unknown> } | undefined) => { modelsError = err; },
    leaked,
  };
}

describe("/agent-admin models", () => {
  it("enforces administrator access, degrades on older engines and refuses unsealed key or typed-id writes", async () => {
    const legacy = await modelsHarness({ providersSupported: false, offerSealedBody: false });
    await legacy.open({ id: "member-1", username: "member.one" });
    expect([legacy.calls, legacy.views, legacy.notices]).toEqual([[], [], [{ text: "Only a workspace administrator can use /agent-admin.", parseUrls: false }]]);
    await legacy.open();
    expect(legacy.notices.at(-1)).toEqual({ text: "This engine does not offer model provider management yet.", parseUrls: false });

    const unsealed = await modelsHarness({
      offerSealedBody: false,
      providers: [{ id: "acme", provider: "openai", dataPolicy: { class: "provider-attested" }, destination: "a".repeat(32), key: "set" }],
      modelsByProvider: { acme: { listed: false } },
    });
    await unsealed.open();
    expect(viewTexts(unsealed.view())).toContain("acme (OpenAI) · key: set · 0 routes");
    await unsealed.click("Add provider");
    expect(viewTexts(unsealed.view())).toContain("This engine must be upgraded before provider keys can be sent from chat.");
    await unsealed.open();
    await unsealed.click("Set key");
    expect(viewTexts(unsealed.view())).toContain("This engine must be upgraded before provider keys can be sent from chat.");
    await unsealed.open();
    await unsealed.click("Choose models");
    await unsealed.submit({ models: "custom-model-1" });
    expect(viewTexts(unsealed.view())).toContain("This engine must be upgraded before typed model IDs can be sent from chat.");
    expect(unsealed.bodies).toEqual([]);
  });

  it("runs two-step provider creation without dry-run provider PUT, seals keys and binds Set Key to destination", async () => {
    const h = await modelsHarness();
    await h.open();
    await h.click("Add provider");
    expect(h.input("key")).toBeUndefined();
    expect(h.input("url")).toBeUndefined();

    // Selecting "other" updates Step 1 in place, carrying typed ID and adding url, plain-http and api without any key input.
    const idAction = h.input("id")!.actionId!;
    await h.selectBlock("kind", "other", { id: { [idAction]: "local-llm" } });
    expect(h.input("id")?.initialValue).toBe("local-llm");
    expect(h.input("url")).toBeDefined();
    expect(h.input("plain-http")).toBeDefined();
    expect(h.input("api")).toBeDefined();
    expect(h.input("key")).toBeUndefined();

    // Plain HTTP mismatch is refused inline and sends nothing.
    const callsBefore = h.calls.length;
    await h.submit({ id: "local-llm", kind: "other", url: "http://127.0.0.1:8000/v1", "plain-http": "", api: "chat", "data-policy": "operator-local" });
    expect(h.fieldMessage("plain-http")).toContain("http://");
    expect(h.calls.length).toBe(callsBefore);

    // Step 1 Next advances straight to Step 2 without calling unsupported PUT /providers/:id?dryRun=true.
    await h.submit({ id: "local-llm", kind: "other", url: "http://127.0.0.1:8000/v1", "plain-http": "http://127.0.0.1:8000/v1", api: "responses", "data-policy": "operator-local" });
    expect(h.calls.some((c) => c.includes("PUT /providers/local-llm?dryRun=true"))).toBe(false);
    const step2 = h.view();
    expect(step2["submit"]).toBeDefined();
    expect(h.input("key")).toBeDefined();
    // Step 2 must contain zero block-action elements (no buttons, selects, or checkboxes inside blocks).
    const step2Blocks = step2["blocks"] as { type?: string }[];
    expect(step2Blocks.filter((b) => b.type === "actions")).toEqual([]);
    expect(step2Blocks.filter((b) => b.type === "input")).toHaveLength(1);
    expect(JSON.stringify(step2)).not.toContain(h.canary);

    // Submitting Step 2 sends ONE sealed PUT /providers/local-llm with entry + key and never leaks the key anywhere.
    await h.submit({ key: h.canary }, step2);
    const saved = h.bodies.find((b) => b.method === "PUT" && b.path === "/providers/local-llm" && b.query === "");
    expect(saved?.sealed).toBe(true);
    expect(saved?.ifMatch).toBe('"rev-0"');
    expect(saved?.body).toMatchObject({
      provider: "openai-compatible",
      url: "http://127.0.0.1:8000/v1",
      plainHttp: "http://127.0.0.1:8000/v1",
      api: "responses",
      dataPolicy: { class: "operator-local" },
      key: h.canary,
    });
    expect(viewTexts(h.view())).toContain("Added provider local-llm.");
    expect(h.leaked()).toBe(false);

    // Set key alone carries the destination digest and handles 409 provider-destination-changed cleanly.
    await h.open();
    await h.click("Set key");
    h.setKeyError(409, { error: "provider-destination-changed" });
    await h.submit({ key: h.canary });
    const keyPut = h.bodies.at(-1);
    expect(keyPut?.method).toBe("PUT");
    expect(keyPut?.path).toBe("/providers/local-llm/key");
    expect(keyPut?.sealed).toBe(true);
    expect(typeof keyPut?.body["destination"]).toBe("string");
    expect(viewTexts(h.view()).join(" ")).toContain("address changed since you opened this view");
    expect(h.signatures.every(Boolean)).toBe(true);
    expect(h.leaked()).toBe(false);
  });

  it("pages listed models newest first, preserves complete selection, reviews dry run before save and handles partial-apply recovery", async () => {
    const models = Array.from({ length: 12 }, (_, i) => ({
      id: `m-${String(i + 1).padStart(2, "0")}`,
      name: i === 0 ? "Model *One* <https://evil.example>" : `Model ${i + 1}`,
      routable: true,
      kind: { value: "chat", source: "provider" },
      released: { value: `2026-11-${String(10 + i).padStart(2, "0")}`, source: "provider" },
      window: i === 11 ? 2048 : 64000,
      capabilities: { reasoning: i % 2 === 0 },
      described: true,
    }));
    const h = await modelsHarness({
      includeProviderRoutes: true,
      providers: [{ id: "acme", provider: "openai", dataPolicy: { class: "provider-attested" }, destination: "b".repeat(32), key: "set" }],
      routes: [
        { id: "openrouter/file-default", provider: "openrouter", model: "file-default", owner: "file" },
        { id: "@acme/m-02", provider: "@acme", model: "m-02", owner: "admin", kind: "openai" },
        { id: "@acme/m-05", provider: "@acme", model: "m-05", owner: "admin", kind: "openai" },
      ],
      modelsByProvider: { acme: { listed: true, models } },
      selectionApplyOutcome: {
        outcome: "partly-applied",
        code: "selection-partly-applied",
        removed: ["@acme/m-02"],
        changed: [],
        added: [],
        notApplied: [{ routeId: "@acme/m-11", state: "held", reason: "publish-refused" }],
        stoppedAgents: [{ agentId: "helper", routeId: "@acme/m-02" }],
        hold: { document: "routes.admin", revision: 4, reason: "publish-refused", stopped: false },
        recovery: ["discard-held", "operator-resolve"],
      },
    });
    await h.open();
    // View routes shows real enabled routes with no unsupported Edit caps or Test route controls.
    await h.click("View routes");
    expect(viewTexts(h.view())).toContain("@acme/m-02");
    expect(h.buttons()).not.toContain("Edit caps");
    expect(h.buttons()).not.toContain("Test route");
    await h.click("Back to providers");

    await h.click("Choose models");
    const page0Texts = viewTexts(h.view());
    // Newest first: m-12 (2026-11-21) is first, and its 2048 window is below 4,000 so it has no checkbox; pick-0 is m-11.
    expect(page0Texts.join("\n")).toContain("window of 2048 tokens is below the engine's 4,000 minimum");
    expect(h.input("pick-0")?.options?.[0]?.value).toBe("m-11");
    expect(h.input("pick-9")).toBeUndefined();

    // Toggle m-11 via checkbox block action, then page to page 1; m-05 stays selected off-page, m-02 on page 1 is unticked.
    await h.selectBlock("pick-0", ["m-11"]);
    await h.click("Next");
    expect(viewTexts(h.view()).join(" ")).toContain("Model *One* <https://evil.example>");
    expect(JSON.stringify(h.view())).not.toContain("mrkdwn");
    await h.submit({ "pick-0": [] });

    // Review shows exact dry-run figures before publishing, preserving untouched m-05 alongside added m-11.
    const reviewTexts = viewTexts(h.view()).join("\n");
    expect(reviewTexts).toContain("@acme/m-11");
    expect(reviewTexts).toContain("@acme/m-02");
    expect(reviewTexts).toContain("Estimated worst day: price unknown for 2 routes.");
    expect(reviewTexts).toContain("Admin day-calls bound: 250 calls/day (bounded in calls only");
    expect(reviewTexts).toContain("Routes after save: 3 of 32.");
    expect(reviewTexts).toContain("Agents stopped by removals: helper (@acme/m-02).");
    const dryBody = h.bodies.at(-1);
    expect(dryBody?.path).toBe("/providers/acme/selection");
    expect(dryBody?.query).toBe("dryRun=true");
    expect(dryBody?.body).toEqual({ models: [{ modelId: "m-05" }, { modelId: "m-11" }], ifRevision: 3 });

    // Save applies, re-reads GET /providers/acme/models and GET /routes, and renders partial-apply recovery.
    const callsBeforeSave = h.calls.length;
    await h.submit({});
    const postSaveCalls = h.calls.slice(callsBeforeSave);
    expect(postSaveCalls).toContain("PUT /providers/acme/selection");
    expect(postSaveCalls).toContain("GET /providers/acme/models");
    expect(postSaveCalls).toContain("GET /routes");
    const partialTexts = viewTexts(h.view()).join("\n");
    expect(partialTexts).toContain("Selection partly applied for acme.");
    expect(partialTexts).toContain("@acme/m-11: held (publish-refused)");
    expect(partialTexts).toContain("Stopped agents: helper on @acme/m-02.");
    expect(partialTexts).toContain("Ask the operator to retry or keep the last good model routes.");

    // Clicking "Keep what is live" sends the complete published live selection (@acme/m-05) back to clear the hold.
    await h.click("Keep what is live");
    const discardBody = h.bodies.at(-1);
    expect(discardBody?.path).toBe("/providers/acme/selection");
    expect(discardBody?.body).toEqual({ ifRevision: 3, models: [{ modelId: "m-05" }] });
    expect(viewTexts(h.view())).toContain("Saved model routes for acme.");
  });

  it("handles unlisted typed model IDs with engine fields line mapping without echoing keys and rejects tampered submissions", async () => {
    const h = await modelsHarness({
      providers: [{ id: "local", provider: "openai-compatible", url: "https://llm.invalid/v1", dataPolicy: { class: "provider-attested" }, destination: "c".repeat(32), key: "set" }],
      routes: [
        { id: "@local/llama-3", provider: "@local", model: "llama-3", owner: "admin", kind: "openai-compatible" },
      ],
      modelsByProvider: { local: { listed: false } },
    });
    await h.open();
    await h.click("Choose models");
    expect(viewTexts(h.view())).toContain("This provider does not list its models.");
    expect(h.input("models")?.initialValue).toBe("llama-3");

    // Pasting a key-shaped line after a blank line is sealed on the wire and mapped from fields:["models[1]"] to line 3 without echoing the key.
    await h.submit({ models: `llama-3\n\n${h.canary}` });
    expect(h.fieldMessage("models")).toContain("line 3");
    expect(h.bodies.at(-1)?.sealed).toBe(true);
    expect(h.leaked()).toBe(false);

    // Custom-URL destination refusal from slice 2 engine is reported cleanly inline.
    h.setSelectionError(400, { error: "route-destination-not-fenced", fields: ["routes[0]"] });
    await h.submit({ models: "llama-3" });
    expect(h.fieldMessage("models")).toContain("custom URL");

    // Tampered modal metadata writes nothing and falls back to providers view.
    const typedForm = h.view();
    const tamperedMeta = { ...JSON.parse(textField(typedForm["private_metadata"])) as Record<string, unknown>, id: "other" };
    const writesBefore = h.bodies.length;
    await h.submit({ models: "llama-3" }, { ...typedForm, private_metadata: JSON.stringify(tamperedMeta) });
    expect(h.bodies.length).toBe(writesBefore);
    expect(viewTexts(h.view()).join(" ")).toContain("local (openai-compatible)");
    expect(JSON.stringify(h.views)).not.toContain("mrkdwn");
  });

  it("preserves disabled routes on typed and listed providers, shows orphans, keeps them on discard-held, and enforces 63-char provider ids", async () => {
    // 1. Typed provider with a disabled route omitted by GET /routes: prefilled, preserved in review/save and discard-held.
    const typed = await modelsHarness({
      includeProviderRoutes: true,
      providers: [{ id: "local", provider: "groq", dataPolicy: { class: "provider-attested" }, destination: "c".repeat(32), key: "set" }],
      routes: [
        { id: "@local/llama-on", provider: "@local", model: "llama-on", owner: "admin", kind: "groq", enabled: true },
        { id: "@local/llama-off", provider: "@local", model: "llama-off", owner: "admin", kind: "groq", enabled: false },
      ],
      modelsByProvider: { local: { listed: false } },
      selectionApplyOutcome: {
        outcome: "partly-applied", code: "selection-partly-applied",
        removed: [], changed: [], added: [],
        notApplied: [{ routeId: "@local/llama-new", state: "held", reason: "publish-refused" }],
        stoppedAgents: [],
        hold: { document: "routes.admin", revision: 4, reason: "publish-refused", stopped: false },
        recovery: ["discard-held", "operator-resolve"],
      },
    });
    await typed.open();
    expect(viewTexts(typed.view())).toContain("local (Groq) · key: set · 1 route (1 disabled)");
    await typed.click("Choose models");
    expect(typed.input("models")?.initialValue).toBe("llama-off\nllama-on");
    expect(viewTexts(typed.view()).join("\n")).toContain("Disabled routes kept unless removed: llama-off.");
    await typed.submit({ models: "llama-off\nllama-on\nllama-new" });
    expect(viewTexts(typed.view()).join("\n")).toContain("Disabled routes preserved (1): @local/llama-off.");
    await typed.submit({});
    expect(viewTexts(typed.view()).join("\n")).toContain("Disabled routes kept: @local/llama-off.");
    await typed.click("Keep what is live");
    expect(typed.bodies.at(-1)?.body).toEqual({ ifRevision: 3, models: [{ modelId: "llama-off" }, { modelId: "llama-on" }] });

    // 2. Listed provider with an off-page disabled route (m-01) and a disabled orphan (m-orphan) not in /models:
    //    page 0 review/save preserves both, page 1 renders both, and discard-held preserves them even if /models returns 502.
    const listedModels = Array.from({ length: 11 }, (_, i) => ({
      id: `m-${String(i + 1).padStart(2, "0")}`,
      name: `Model ${i + 1}`,
      routable: true,
      kind: { value: "chat", source: "provider" },
      released: { value: `2026-11-${String(10 + i).padStart(2, "0")}`, source: "provider" },
      window: 64000,
      capabilities: {},
      described: true,
    }));
    const listed = await modelsHarness({
      includeProviderRoutes: true,
      providers: [{ id: "acme", provider: "openai", dataPolicy: { class: "provider-attested" }, destination: "b".repeat(32), key: "set" }],
      routes: [
        { id: "@acme/m-05", provider: "@acme", model: "m-05", owner: "admin", kind: "openai", enabled: true },
        { id: "@acme/m-01", provider: "@acme", model: "m-01", owner: "admin", kind: "openai", enabled: false },
        { id: "@acme/m-orphan", provider: "@acme", model: "m-orphan", owner: "admin", kind: "openai", enabled: false },
      ],
      modelsByProvider: { acme: { listed: true, models: listedModels } },
      selectionApplyOutcome: {
        outcome: "partly-applied", code: "selection-partly-applied",
        removed: [], changed: [], added: [],
        notApplied: [{ routeId: "@acme/m-11", state: "held", reason: "publish-refused" }],
        stoppedAgents: [],
        hold: { document: "routes.admin", revision: 4, reason: "publish-refused", stopped: false },
        recovery: ["discard-held", "operator-resolve"],
      },
    });
    await listed.open();
    await listed.click("Choose models");
    expect(viewTexts(listed.view()).join("\n")).toContain("Selected: 3 (2 disabled).");
    // Page 1 shows both the disabled listed route (m-01) and the disabled orphan (m-orphan).
    await listed.click("Next");
    const page1 = viewTexts(listed.view()).join("\n");
    expect(page1).toContain("disabled admin route (@acme/m-01)");
    expect(page1).toContain("not in provider list · disabled admin route (@acme/m-orphan)");
    // Return to page 0, tick m-11, review & save from page 0: off-page m-01 and m-orphan stay preserved.
    await listed.click("Previous");
    await listed.selectBlock("pick-0", ["m-11"]);
    await listed.submit({});
    expect(listed.bodies.at(-1)?.body).toEqual({
      models: [{ modelId: "m-01" }, { modelId: "m-05" }, { modelId: "m-11" }, { modelId: "m-orphan" }],
      ifRevision: 3,
    });
    expect(viewTexts(listed.view()).join("\n")).toContain("Disabled routes preserved (2): @acme/m-01, @acme/m-orphan.");
    await listed.submit({});
    // Even if /providers/acme/models fails with 502 during discard-held, GET /providers preserves all configured routes.
    listed.setModelsError({ status: 502, body: { error: "provider-list-unavailable" } });
    await listed.click("Keep what is live");
    expect(listed.bodies.at(-1)?.body).toEqual({
      ifRevision: 3,
      models: [{ modelId: "m-01" }, { modelId: "m-05" }, { modelId: "m-orphan" }],
    });

    // 3. Step 1 Add provider rejects a 64-char provider ID inline and accepts a 63-char ID.
    await typed.open();
    await typed.click("Add provider");
    const writesBefore = typed.bodies.length;
    await typed.submit({ id: "a".repeat(64), kind: "openai", "data-policy": "provider-attested" });
    expect(typed.fieldMessage("id")).toContain("63");
    expect(typed.bodies.length).toBe(writesBefore);
    await typed.submit({ id: "a".repeat(63), kind: "openai", "data-policy": "provider-attested" });
    expect(typed.input("key")).toBeDefined();
  });

  it("handles channel-lesson Undo clicks and /agent-admin Lessons preview and promote flow (ADR 0084)", async () => {
    const { app, commands } = await loaded();
    const lessonId = "11111111-1111-4111-8111-111111111111";
    const initialBlocks = [
      { type: "section", text: { type: "mrkdwn", text: "Answer." } },
      { type: "context", blockId: "token-agent-lesson-note-text", elements: [{ type: "mrkdwn", text: "Noted for this channel." }] },
      { type: "actions", blockId: "token-agent-lesson-note", elements: [{ type: "button", actionId: "token-agent-lesson-undo", text: { type: "plain_text", text: "Undo" }, value: `buddy:${lessonId}` }] },
    ];
    const msg = stored({ id: "msg-undo", sender: "bot-buddy", room: "chan-listed", blocks: initialBlocks });
    const w = world({ status: 200, body: { outcome: "accepted", botUserId: "bot-buddy" } }, "{}", msg);
    await app.executeBlockActionHandler({
      getInteractionData: () => ({
        actionId: "token-agent-lesson-undo",
        value: `buddy:${lessonId}`,
        room: { id: "chan-listed" },
        user: { id: "user-1", username: "alice" },
        message: { id: "msg-undo", room: { id: "chan-listed" } },
      }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, w.read, w.http, {}, w.modify);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.forwarded).toEqual([{
      url: "http://runner.invalid:8090/relay",
      signed: true,
      body: { kind: "lesson-undo", agentId: "buddy", lessonId, roomId: "chan-listed", replyId: "msg-undo", userId: "user-1", username: "alice", appVersion: expect.any(String) as unknown, nonce: expect.any(String) as unknown },
    }]);
    expect(msg.state.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "Answer." } },
      { type: "context", blockId: "token-agent-lesson-note-text", elements: [{ type: "mrkdwn", text: "Undone. Removed from this channel's lessons." }] },
    ]);
    expect(w.notices).toEqual([{ to: "user-1", room: "chan-listed", text: "Undone. Removed from this channel's lessons.", sender: "relay-bot" }]);

    // When deletion succeeds and the message updater fails transiently, Undo confirms immediately and retries the edit.
    const transientMsg = stored({ id: "msg-undo-retry", sender: "bot-buddy", room: "chan-listed", blocks: initialBlocks });
    const tw = world({ status: 200, body: { outcome: "accepted", botUserId: "bot-buddy" } }, "{}", transientMsg);
    const origFinish = transientMsg.updater.finish;
    let finishAttempts = 0;
    transientMsg.updater.finish = () => {
      finishAttempts += 1;
      if (finishAttempts === 1) return Promise.reject(new Error("transient-updater-error"));
      return origFinish();
    };
    await app.executeBlockActionHandler({
      getInteractionData: () => ({
        actionId: "token-agent-lesson-undo",
        value: `buddy:${lessonId}`,
        room: { id: "chan-listed" },
        user: { id: "user-1", username: "alice" },
        message: { id: "msg-undo-retry", room: { id: "chan-listed" } },
      }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, tw.read, tw.http, {}, tw.modify);
    await new Promise((r) => setTimeout(r, 120));
    expect(finishAttempts).toBe(2);
    expect(tw.notices).toEqual([{ to: "user-1", room: "chan-listed", text: "Undone. Removed from this channel's lessons.", sender: "relay-bot" }]);
    expect(transientMsg.state.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "Answer." } },
      { type: "context", blockId: "token-agent-lesson-note-text", elements: [{ type: "mrkdwn", text: "Undone. Removed from this channel's lessons." }] },
    ]);

    // When the message updater fails permanently after deletion, the user still receives the confirmation notice.
    const permMsg = stored({ id: "msg-undo-fail", sender: "bot-buddy", room: "chan-listed", blocks: initialBlocks });
    const pw = world({ status: 200, body: { outcome: "accepted", botUserId: "bot-buddy" } }, "{}", permMsg);
    let permAttempts = 0;
    permMsg.updater.finish = () => {
      permAttempts += 1;
      return Promise.reject(new Error("permanent-updater-error"));
    };
    await app.executeBlockActionHandler({
      getInteractionData: () => ({
        actionId: "token-agent-lesson-undo",
        value: `buddy:${lessonId}`,
        room: { id: "chan-listed" },
        user: { id: "user-1", username: "alice" },
        message: { id: "msg-undo-fail", room: { id: "chan-listed" } },
      }),
      getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
    }, pw.read, pw.http, {}, pw.modify);
    await new Promise((r) => setTimeout(r, 320));
    expect(permAttempts).toBe(3);
    expect(pw.notices).toEqual([{ to: "user-1", room: "chan-listed", text: "Undone. Removed from this channel's lessons.", sender: "relay-bot" }]);

    // /agent-admin agents atlas -> Lessons -> Promote to all rooms -> preview full text -> Confirm promote.
    const admin = commands.find((one) => one.command === "agent-admin")!;
    const aw = adminWorld();
    let scope = "room";
    let revision = 1;
    const calls: string[] = [];
    const lessonRow = () => ({ lessonId, agentId: "atlas", scope, roomId: scope === "room" ? "chan-1" : null, text: "List draft PRs separately.", taintPersonal: false, revision });
    const http = {
      get: async (url: string) => {
        const u = new URL(url);
        calls.push(`GET ${u.pathname}${u.search}`);
        if (u.pathname === "/v1/admin/agents/atlas") return { statusCode: 200, content: JSON.stringify(demoAgent) };
        if (u.pathname === "/v1/admin/agents/atlas/lessons") return { statusCode: 200, content: JSON.stringify({ items: [lessonRow()] }) };
        return { statusCode: 404, content: JSON.stringify({ error: "not-found" }) };
      },
      post: async (url: string) => {
        const u = new URL(url);
        calls.push(`POST ${u.pathname}${u.search}`);
        if (u.search === "?dryRun=true") return { statusCode: 200, content: JSON.stringify({ ok: true, applied: false, dryRun: true, lesson: lessonRow() }) };
        scope = "agent";
        revision = 2;
        return { statusCode: 200, content: JSON.stringify({ ok: true, applied: true, outcome: "promoted", revision, lesson: lessonRow() }) };
      },
      del: async (url: string) => {
        const u = new URL(url);
        calls.push(`DELETE ${u.pathname}`);
        return { statusCode: 200, content: JSON.stringify({ ok: true, applied: true }) };
      },
    };
    const click = (label: string) => {
      const current = aw.views.at(-1)?.view ?? {};
      const buttons = (current["blocks"] as { elements?: { actionId: string; text: { text: string }; value: string }[] }[]).flatMap((one) => one.elements ?? []);
      const button = buttons.find((one) => one.text.text === label)!;
      return app.executeBlockActionHandler({
        getInteractionData: () => ({ actionId: button.actionId, value: button.value, container: { type: "view", id: "v-lessons" }, triggerId: "t-1", user: actingAdmin }),
        getInteractionResponder: () => ({ successResponse: () => ({ success: true }) }),
      }, aw.read, http, {}, aw.modify);
    };
    await admin.executor(adminContext(["agents", "atlas"]), aw.read, aw.modify, http, {});
    await click("Lessons");
    expect(viewTexts(aw.views.at(-1)!.view).join("\n")).toContain("[Channel chan-1] List draft PRs separately.");
    await click("Promote to all rooms");
    expect(viewTexts(aw.views.at(-1)!.view).join("\n")).toContain("Promote this Channel chan-1 lesson to all rooms for atlas?");
    expect(viewTexts(aw.views.at(-1)!.view).join("\n")).toContain("List draft PRs separately.");
    await click("Confirm promote");
    expect(viewTexts(aw.views.at(-1)!.view).join("\n")).toContain("Lesson promoted to all rooms.");
    expect(viewTexts(aw.views.at(-1)!.view).join("\n")).toContain("[All rooms] List draft PRs separately.");
    expect(calls).toEqual([
      "GET /v1/admin/agents/atlas",
      "GET /v1/admin/agents/atlas/lessons?scope=all&limit=200",
      `POST /v1/admin/agents/atlas/lessons/${lessonId}/promote?dryRun=true`,
      `POST /v1/admin/agents/atlas/lessons/${lessonId}/promote`,
      "GET /v1/admin/agents/atlas/lessons?scope=all&limit=200",
    ]);
  });
});
