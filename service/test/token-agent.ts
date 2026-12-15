import { constants, type KeyObject, publicEncrypt } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signedHeaders, signatureHeader, timestampHeader, verify } from "../signing.ts";
import { loadTeam, type Team } from "../team.ts";
import type { SocketLike } from "../token-agent/ddp.ts";
import type { OwnerLock } from "../token-agent/presence.ts";
import { askerRoles, type MissingRolesPolicy, relayRoleLookup } from "../token-agent/relay-roles.ts";

// A fake Rocket.Chat for the token agent's tests: the REST routes the
// transport calls, as a fetch function, and the live DDP connection, as a
// socket factory, over one in-memory workspace. It keeps the behaviours the
// spike measured in a test workspace: a bot reads any public channel through
// chat.syncMessages but no private group or DM it is not in (row 9), blocks
// stay on chat.sendMessage (row 5), deactivation closes the live connection
// and every later call answers 401 (row 12), and two connections on one
// token are both served (row 13). It can hold several bots, each with its own
// token, as one host's agents share a workspace; a bot made through REST has
// the bot role and type "user". users.info reports whether an account is
// active, and, as Rocket.Chat's getFullUserData does for a bot token, another
// person's roles only when the bot holds view-full-other-user-info
// (`botHasFullUserInfo`), its own roles always; rooms.info a DM's member ids,
// and channels.members or groups.members a room's members by username, with
// no roles, type or active. Every id, name and text is synthetic.

export interface FakeMessage {
  _id: string; rid: string; tmid?: string; msg: string; ts: string; t?: string;
  u: { _id: string; username: string };
  mentions: { _id: string; username: string }[];
  files?: { _id: string; name: string; type: string; size: number }[];
  attachments?: { title_link: string }[];
  blocks?: unknown[];
  editedAt?: string;
  editedBy?: { _id: string; username: string };
  /** Set on a post an integration made (an incoming webhook posting as some user). */
  bot?: { i: string };
}

export const bot = { id: "bot-token-1", username: "buddy-token-check" };
export const token = "synthetic-token-value-0123456789";

export interface FakeBot { id: string; username: string; token: string; type?: string }

/**
 * `logout`: POST /api/v1/logout ends the caller's token, as the workspace does; off, it answers 404 and a retirement stays
 * unconfirmed. A function holds each logout until the promise it returns settles, as a slow workspace would.
 */
export function fakeRocketChat(bots: readonly FakeBot[] = [{ ...bot, token, type: "bot" }], options: { botHasFullUserInfo?: boolean; logout?: boolean | (() => Promise<void>); permissions?: Record<string, readonly string[]> } = {}) {
  const first = bots[0] ?? { ...bot, token };
  const users = new Map<string, { username: string; roles: string[]; type: string; active: boolean; federated?: boolean }>(bots.map((one) => [one.id, { username: one.username, roles: ["bot"], type: one.type ?? "user", active: true }]));
  const revoked = new Set<string>();
  const rooms = new Map<string, { t: string; members: Set<string>; ro?: boolean; muted?: string[] }>();
  const messages: FakeMessage[] = [];
  const files = new Map<string, { bytes: Buffer; rid: string }>();
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const sockets = new Set<{ botId?: string; subscribed: boolean; subChanged: boolean; deliver(frame: Record<string, unknown>): void; close(): void }>();
  let seq = 0;
  let clock = Date.now() - 60_000;
  const nextId = (prefix: string) => `${prefix}${String(++seq).padStart(4, "0")}`;
  const now = () => new Date((clock += 1000)).toISOString();

  // Frames queued for delivery and REST calls not yet answered: drain() waits until none are left.
  let busy = 0;
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    busy += 1;
    try { return await serve(input, init); } finally { busy -= 1; }
  };
  const serve = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    const path = url.pathname.replace(/^\/api\/v1\//, "");
    calls.push({ method: init?.method ?? "GET", path, ...(body === undefined ? {} : { body }) });
    const me = bots.find((one) => one.id === headers.get("X-User-Id") && one.token === headers.get("X-Auth-Token") && !revoked.has(one.id));
    if (me === undefined) return json(401, { status: "error", message: "You must be logged in to do this." });
    const member = (rid: string) => rooms.get(rid)?.members.has(me.id) === true;
    const q = (name: string) => url.searchParams.get(name) ?? "";
    if (url.pathname.startsWith("/file-upload/")) {
      const fileId = url.pathname.split("/")[2] ?? "";
      const file = files.get(fileId);
      if (file === undefined) return json(404, {});
      if (rooms.get(file.rid)?.t !== "c" && !member(file.rid)) return json(403, {});
      return new Response(new Uint8Array(file.bytes), { status: 200, headers: { "content-length": String(file.bytes.length) } });
    }
    switch (path) {
      // getBaseUserFields: the caller's id, username, active and roles; no type or federation.
      case "me": return json(200, { _id: me.id, username: me.username, active: users.get(me.id)?.active ?? true, roles: users.get(me.id)?.roles ?? ["bot"], success: true });
      case "subscriptions.get": return json(200, { update: [...rooms].filter(([, room]) => room.members.has(me.id)).map(([rid, room]) => ({ rid, t: room.t })), success: true });
      case "chat.syncMessages": {
        const room = rooms.get(q("roomId"));
        if (room === undefined || (room.t !== "c" && !member(q("roomId")))) return json(403, { success: false, error: "Not allowed" });
        const since = Date.parse(q("lastUpdate"));
        return json(200, { result: { updated: messages.filter((m) => m.rid === q("roomId") && Date.parse(m.editedAt ?? m.ts) > since), deleted: [] }, success: true });
      }
      case "chat.getMessage": {
        const found = messages.find((m) => m._id === q("msgId"));
        if (found === undefined || (rooms.get(found.rid)?.t !== "c" && !member(found.rid))) return json(400, { success: false, errorType: "error-not-allowed" });
        return json(200, { message: found, success: true });
      }
      case "chat.getThreadMessages": {
        const root = messages.find((m) => m._id === q("tmid"));
        if (root === undefined) return json(400, { success: false, errorType: "error-invalid-message" });
        return json(200, { messages: messages.filter((m) => m.tmid === root._id), success: true });
      }
      case "users.info": {
        const user = users.get(q("userId"));
        if (user === undefined) return json(400, { success: false });
        // Roles are in fullFields: a self read, or a bot granted view-full-other-user-info, sees them; no one else does.
        const { roles, ...shown } = user;
        const full = q("userId") === me.id || options.botHasFullUserInfo === true;
        return json(200, { user: { _id: q("userId"), ...shown, ...(full ? { roles } : {}) }, success: true });
      }
      case "rooms.info": {
        const room = rooms.get(q("roomId"));
        if (room === undefined || (room.t !== "c" && !member(q("roomId")))) return json(400, { success: false, errorType: "error-not-allowed" });
        return json(200, { room: { _id: q("roomId"), t: room.t, ro: room.ro, muted: room.muted, ...(room.t === "d" ? { uids: [...room.members] } : {}) }, success: true });
      }
      case "channels.members":
      case "groups.members": {
        const room = rooms.get(q("roomId"));
        if (room?.t !== (path === "channels.members" ? "c" : "p") || (room.t === "p" && !member(q("roomId")))) return json(400, { success: false, errorType: "error-room-not-found" });
        const matching = [...room.members].flatMap((id) => { const user = users.get(id); return user?.username.includes(q("filter")) === true ? [{ _id: id, username: user.username }] : []; });
        const offset = Number(q("offset") || "0"), count = Number(q("count") || "50");
        return json(200, { members: matching.slice(offset, offset + count), count, offset, total: matching.length, success: true });
      }
      case "chat.sendMessage": {
        const message = body?.["message"] as { _id?: string; rid: string; tmid?: string; msg: string; blocks?: unknown[]; parseUrls?: boolean };
        if (message.parseUrls !== false || JSON.stringify(body?.["previewUrls"]) !== "[]") return json(400, { success: false, errorType: "error-url-previews-requested" });
        if (!member(message.rid)) return json(403, { success: false, errorType: "error-not-allowed" });
        const stored: FakeMessage = { _id: message._id ?? nextId("sent"), rid: message.rid, ...(message.tmid === undefined ? {} : { tmid: message.tmid }), msg: message.msg, ts: now(), u: { _id: me.id, username: me.username }, mentions: [], ...(message.blocks === undefined ? {} : { blocks: message.blocks }) };
        messages.push(stored);
        push(stored);
        return json(200, { message: stored, success: true });
      }
      case "chat.update": {
        const found = messages.find((m) => m._id === body?.["msgId"] && m.rid === body["roomId"]);
        if (found?.u._id !== me.id) return json(400, { success: false, errorType: "error-action-not-allowed" });
        if (JSON.stringify(body?.["previewUrls"]) !== "[]") return json(400, { success: false, errorType: "error-url-previews-requested" });
        found.msg = String(body?.["text"]);
        found.editedAt = now();
        return json(200, { message: found, success: true });
      }
      case "permissions.listAll": {
        const grants: Record<string, readonly string[]> = {
          "add-user-to-any-c-room": ["admin"],
          "add-user-to-any-p-room": [],
          "add-user-to-joined-room": ["admin", "owner", "moderator"],
          "remove-user": ["admin", "owner", "moderator"],
          ...options.permissions,
        };
        return json(200, { update: Object.entries(grants).map(([_id, roles]) => ({ _id, roles: [...roles] })), remove: [], success: true });
      }
      case "logout": {
        if (options.logout === undefined || options.logout === false) return json(404, { success: false });
        if (options.logout !== true) await options.logout();
        revoked.add(me.id);
        for (const open of [...sockets]) if (open.botId === me.id) open.close();
        return json(200, { status: "success", data: { message: "You've been logged out!" } });
      }
      default: return json(404, { success: false });
    }
  };

  function push(message: FakeMessage) {
    const room = rooms.get(message.rid);
    if (room === undefined) return;
    for (const socket of sockets) if (socket.subscribed && room.members.has(socket.botId ?? "")) socket.deliver({ msg: "changed", collection: "stream-room-messages", id: "id", fields: { eventName: "__my_messages__", args: [message, { roomType: room.t }] } });
  }

  const socket = (url: string): SocketLike => {
    if (!url.endsWith("/websocket")) throw new Error("not a DDP url");
    const listeners: Record<string, ((event: { data?: unknown; code?: number }) => void)[]> = {};
    let open = true;
    const emit = (type: string, event: { data?: unknown; code?: number } = {}) => { for (const listener of listeners[type] ?? []) listener(event); };
    const server: { botId?: string; subscribed: boolean; subChanged: boolean; deliver(frame: Record<string, unknown>): void; close(): void } = {
      subscribed: false,
      subChanged: false,
      deliver(frame: Record<string, unknown>) {
        if (!open) return;
        busy += 1;
        queueMicrotask(() => { try { emit("message", { data: JSON.stringify(frame) }); } finally { busy -= 1; } });
      },
      close() { if (!open) return; open = false; sockets.delete(server); queueMicrotask(() => { emit("close", { code: 1005 }); }); },
    };
    sockets.add(server);
    queueMicrotask(() => { emit("open"); });
    return {
      addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
      removeEventListener(type, listener) { listeners[type] = (listeners[type] ?? []).filter((one) => one !== listener); },
      close() { server.close(); },
      send(data) {
        const frame = JSON.parse(data) as { msg: string; id?: string; method?: string; params?: { resume?: string }[]; name?: string };
        if (frame.msg === "connect") server.deliver({ msg: "connected", session: "s" });
        else if (frame.msg === "method" && frame.method === "login") {
          const owner = bots.find((one) => one.token === frame.params?.[0]?.resume && !revoked.has(one.id));
          if (owner !== undefined) { server.botId = owner.id; server.deliver({ msg: "result", id: frame.id, result: { id: owner.id } }); }
          else server.deliver({ msg: "result", id: frame.id, error: { error: 403, reason: "You've been logged out by the server. Please log in again." } });
        } else if (frame.msg === "sub") {
          const ok = server.botId !== undefined && (frame.name === "stream-room-messages" || frame.name === "stream-notify-user");
          if (ok && frame.name === "stream-room-messages") server.subscribed = true;
          if (ok && frame.name === "stream-notify-user") server.subChanged = true;
          server.deliver(ok ? { msg: "ready", subs: [frame.id] } : { msg: "nosub", id: frame.id });
        }
      },
    };
  };

  return {
    fetch: fetchImpl, socket, calls, messages, users, rooms,
    room(rid: string, t: string, members: string[]) { rooms.set(rid, { t, members: new Set(members) }); },
    /** Adds a user to a room and delivers `subscriptions-changed` `"inserted"` to that bot's live sockets. */
    addMember(rid: string, userId: string) {
      rooms.get(rid)?.members.add(userId);
      for (const socket of sockets) if (socket.subChanged && socket.botId === userId) socket.deliver({ msg: "changed", collection: "stream-notify-user", id: "id", fields: { eventName: `${userId}/subscriptions-changed`, args: ["inserted", { rid }] } });
    },
    /** Removes a user from a room and delivers `subscriptions-changed` `"removed"` to that bot's live sockets. */
    removeMember(rid: string, userId: string) {
      rooms.get(rid)?.members.delete(userId);
      for (const socket of sockets) if (socket.subChanged && socket.botId === userId) socket.deliver({ msg: "changed", collection: "stream-notify-user", id: "id", fields: { eventName: `${userId}/subscriptions-changed`, args: ["removed", { rid }] } });
    },
    user(id: string, username: string, extra: { roles?: string[]; type?: string; federated?: boolean } = {}) { users.set(id, { username, roles: extra.roles ?? ["user"], type: extra.type ?? "user", active: true, ...(extra.federated === undefined ? {} : { federated: extra.federated }) }); },
    /** The admin deactivates or reactivates a person's account. */
    setActive(id: string, active: boolean) { const user = users.get(id); if (user !== undefined) user.active = active; },
    /** A person posts; `live: false` models a message sent while the agent was away. */
    /** `mention: true` names the first bot; a list names those bots. */
    /** `at` sets the message's server time, as a skewed clock or a late write in another room would. */
    post(userId: string, rid: string, text: string, options: { tmid?: string; mention?: boolean | readonly string[]; live?: boolean; at?: number; file?: { name: string; type: string; bytes: Buffer }; files?: { name: string; type: string; bytes: Buffer }[]; integration?: boolean } = {}): FakeMessage {
      const user = users.get(userId);
      if (user === undefined) throw new Error("unknown user");
      const posted = [...(options.file === undefined ? [] : [options.file]), ...(options.files ?? [])].map((file) => ({ _id: nextId("file"), ...file }));
      for (const file of posted) files.set(file._id, { bytes: file.bytes, rid });
      const message: FakeMessage = {
        _id: nextId("msg"), rid, msg: text, ts: options.at === undefined ? now() : new Date(options.at).toISOString(), u: { _id: userId, username: user.username },
        mentions: bots.filter((one) => options.mention === true ? one === first : typeof options.mention === "object" && options.mention.includes(one.id)).map((one) => ({ _id: one.id, username: one.username })),
        ...(options.tmid === undefined ? {} : { tmid: options.tmid }),
        ...(options.integration === true ? { bot: { i: "integration-1" } } : {}),
        ...(posted.length === 0 ? {} : { files: posted.map((file) => ({ _id: file._id, name: file.name, type: file.type, size: file.bytes.length })), attachments: posted.map((file) => ({ title_link: `/file-upload/${file._id}/${encodeURIComponent(file.name)}` })) }),
      };
      messages.push(message);
      if (options.live !== false) push(message);
      return message;
    },
    /**
     * Someone with edit-message changes a message to `text`, naming the first bot: Rocket.Chat sends it again live with
     * the same id and original author, fresh mentions, and editedAt and editedBy.
     */
    edit(messageId: string, editorId: string, text: string): void {
      const found = messages.find((m) => m._id === messageId);
      const editor = users.get(editorId);
      if (found === undefined || editor === undefined) throw new Error("unknown message or editor");
      Object.assign(found, { msg: text, mentions: [{ _id: first.id, username: first.username }], editedAt: now(), editedBy: { _id: editorId, username: editor.username } });
      push(found);
    },
    /** The admin turns the bot off: its tokens die and its live connections close at once (spike row 12). */
    deactivate(botId = first.id) { revoked.add(botId); for (const open of [...sockets]) if (open.botId === botId) open.close(); },
    /** The server drops the live connection, as a network fault or a restart does. */
    dropLive() { for (const open of [...sockets]) open.close(); },
    liveCount: (botId?: string) => [...sockets].filter((open) => open.subscribed && (botId === undefined || open.botId === botId)).length,
    sentBy: (rid: string, botId = first.id) => messages.filter((m) => m.rid === rid && m.u._id === botId),
    /**
     * Resolves once the workspace is quiet: every frame it sent has reached the listeners, and the work they started
     * has no REST call open, through a whole turn of the event loop that made no new call. No clock is involved.
     */
    async drain(): Promise<void> {
      for (let turn = 0; turn < 1000; turn += 1) {
        const made = calls.length;
        await new Promise((resolve) => { setImmediate(resolve); });
        if (busy === 0 && calls.length === made) return;
      }
      throw new Error("the fake Rocket.Chat never went quiet");
    },
  };
}

/** The relay secret the fake relay routes below share with the engine in these tests. */
export const relaySecret = "synthetic-relay-secret-synthetic-relay";

/**
 * The relay app's signed POST /asker-roles (tools/token-app/src/asker-roles.ts) over this workspace's users, as the
 * app's user.read sees them: `{ found, roles, type, active }` or `{ found: false }`, a bad signature 401, a repeated
 * nonce 409. `down` answers that status instead, or refuses the connection at 0; `unknown` hides users from it, as a
 * user deleted between two reads; `asked` lists every user id it was asked for, in order.
 */
export function fakeAskerRoles(rc: ReturnType<typeof fakeRocketChat>) {
  const url = "http://rc.invalid/api/apps/public/relay-app/asker-roles";
  const state: { down?: number | undefined; unknown: Set<string>; asked: string[] } = { unknown: new Set(), asked: [] };
  const seen = new Set<string>();
  const fetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (state.down === 0) return Promise.reject(new TypeError("fetch failed"));
    if (state.down !== undefined) return Promise.resolve(Response.json({ error: "down" }, { status: state.down }));
    const body = typeof init?.body === "string" ? init.body : "";
    const headers = new Headers(init?.headers);
    if (!verify(relaySecret, headers.get(signatureHeader) ?? undefined, headers.get(timestampHeader) ?? undefined, body)) return Promise.resolve(Response.json({ error: "signature" }, { status: 401 }));
    const asked = JSON.parse(body) as { nonce?: unknown; userId?: unknown };
    if (Object.keys(asked).sort().join(",") !== "nonce,userId" || typeof asked.nonce !== "string" || typeof asked.userId !== "string") return Promise.resolve(Response.json({ error: "shape" }, { status: 400 }));
    if (seen.has(asked.nonce)) return Promise.resolve(Response.json({ error: "replay" }, { status: 409 }));
    seen.add(asked.nonce);
    state.asked.push(asked.userId);
    const user = state.unknown.has(asked.userId) ? undefined : rc.users.get(asked.userId);
    return Promise.resolve(Response.json(user === undefined ? { found: false } : { found: true, roles: user.roles, type: user.type, active: user.active }));
  };
  return { url, fetch, state };
}

/**
 * The host's role ladder as main.ts builds it, over this workspace: through the fake relay's POST /asker-roles, or with
 * `relay: false` none, leaving the missing-roles policy (allow-without-roles unless set).
 */
export function testRoles(rc: ReturnType<typeof fakeRocketChat>, options: { relay?: boolean; policy?: MissingRolesPolicy; log?: (line: Record<string, unknown>) => void; changed?: () => void } = {}) {
  const relay = fakeAskerRoles(rc);
  const roles = askerRoles({
    lookup: options.relay === false ? undefined : relayRoleLookup({ url: relay.url, sign: (body) => signedHeaders(relaySecret, body), fetch: relay.fetch }),
    policy: options.policy ?? "allow-without-roles", log: options.log ?? (() => undefined), changed: options.changed,
  });
  return { roles, relay: relay.state };
}

/** The engine's single-owner lock in one process: a second acquire waits until the first holder releases. */
export function memoryLock(): OwnerLock & { holders(): number; lose(): void } {
  let held = false;
  let lose: (reason: unknown) => void = () => undefined;
  const waiting: (() => void)[] = [];
  return {
    async acquire() {
      while (held) await new Promise<void>((resolve) => { waiting.push(resolve); });
      held = true;
      const lost = new Promise<unknown>((resolve) => { lose = resolve; });
      return { lost, release: () => { held = false; waiting.shift()?.(); return Promise.resolve(); } };
    },
    holders: () => (held ? 1 : 0),
    lose() { lose("lock-gone"); },
  };
}

export { until } from "./until.ts";

/** The tools a token agent answers with in these tests: no credentials required. */
export const tokenTestTools = ["rocketchat_thread_read", "rocketchat_attachment_read", "docs_search", "docs_read"] as const;

/**
 * A synthetic team, token-test, read by the real loader from its own throwaway folder, so no token agent test
 * depends on a real team's configuration. `extra` adds extra tools to its list.
 */
export function tokenTestTeam(extra: readonly string[] = []): Team {
  const dir = mkdtempSync(join(tmpdir(), "token-team-"));
  try {
    const folder = join(dir, "token-test");
    mkdirSync(folder);
    const app = { nameSlug: "token-test", command: "token-test", commandExample: "a synthetic question" };
    writeFileSync(join(folder, "team.json"), JSON.stringify({ agent: { id: "token-test", name: "Token test agent", description: "A synthetic team for the token agent's tests." }, tools: [...tokenTestTools, ...extra], app }));
    writeFileSync(join(folder, "instructions.md"), "Answer the synthetic question from the thread and the docs.\n");
    return loadTeam(dir, "token-test");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * The page's token handover routes (token-agent/token-claim.ts), as wire contract v2 states them: each seat with its
 * pending claim and mint state, each token given once as a payload sealed to the engine's public key (RSA-OAEP,
 * SHA-256), a repeated claim answered 409 and an unknown one 404, and every route called kept in order. `beforeAck`
 * runs inside each acknowledgement, before it answers; `list` rewrites a seat as the listing shows it.
 */
export function fakeTokenPage(engineId: string, publicKey: KeyObject) {
  const seats = new Map<string, { botUserId: string; botUsername: string; claimId: string | null; mintState: string; token?: string | undefined }>();
  const consumed = new Set<string>();
  const unacked = new Map<string, string>();
  const calls: string[] = [];
  const hooks: { beforeAck?: (seatId: string) => void; seal?: (inner: Record<string, unknown>) => Record<string, unknown>; list?: (seat: Record<string, unknown>) => Record<string, unknown>; ack?: (seatId: string, claimId: string) => number | undefined } = {};
  let next = 0;
  const answer = (status: number, json: unknown) => ({ status, body: Buffer.from(JSON.stringify(json)) });
  return {
    seats, calls, hooks,
    /** A new token for the seat's bot, offered under a new claim id; returns the claim id. */
    mint(seatId: string, bot: { id: string; username: string; token: string }): string {
      next += 1;
      const claimId = `claim-${String(next)}`;
      seats.set(seatId, { botUserId: bot.id, botUsername: bot.username, claimId, mintState: "minted", token: bot.token });
      return claimId;
    },
    /** The page's answer to one of its three routes, or undefined for any other path. */
    execute(req: { url: string; body?: Buffer | undefined }): { status: number; body: Buffer } | undefined {
      const route = new URL(req.url).pathname.split(".").at(-1) ?? "";
      if (!["tokenClaims", "tokenClaim", "tokenAck"].includes(route)) return undefined;
      calls.push(route);
      const asked = JSON.parse(req.body?.toString("utf8") ?? "{}") as { seatId?: string; claimId?: string };
      const seatId = asked.seatId ?? "";
      const seat = seats.get(seatId);
      if (route === "tokenClaims") return answer(200, { success: true, engineId, seats: [...seats].map(([id, one]) => {
        const listed = { seatId: id, botUserId: one.botUserId, botUsername: one.botUsername, seatState: "claimed", claimId: one.claimId, mintState: one.mintState, mintedAt: null };
        return hooks.list?.(listed) ?? listed;
      }) });
      if (route === "tokenAck") {
        hooks.beforeAck?.(seatId);
        const forced = hooks.ack?.(seatId, asked.claimId ?? "");
        if (forced !== undefined) return answer(forced, { success: forced === 200, seatId, claimId: asked.claimId });
        // Read after the hook: a seat removed meanwhile has ended its claim.
        const now = seats.get(seatId);
        if (now === undefined || unacked.get(asked.claimId ?? "") !== seatId) return answer(404, { success: false, error: "claim-not-found" });
        unacked.delete(asked.claimId ?? "");
        seats.set(seatId, { ...now, mintState: "acked" });
        return answer(200, { success: true, seatId, claimId: asked.claimId });
      }
      if (consumed.has(asked.claimId ?? "")) return answer(409, { success: false, error: "claim-already-consumed" });
      if (seat === undefined || seat.claimId !== asked.claimId || seat.token === undefined) return answer(404, { success: false, error: "claim-not-found" });
      const outer = { seatId, claimId: seat.claimId, botUserId: seat.botUserId, botUsername: seat.botUsername };
      const inner = hooks.seal?.({ ...outer, token: seat.token }) ?? { ...outer, token: seat.token };
      const sealedPayload = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(JSON.stringify(inner))).toString("base64");
      consumed.add(seat.claimId);
      unacked.set(seat.claimId, seatId);
      seats.set(seatId, { ...seat, claimId: null, mintState: "claimed", token: undefined });
      return answer(200, { success: true, ...outer, sealedPayload });
    },
  };
}
