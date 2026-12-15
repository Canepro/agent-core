import { randomUUID } from "node:crypto";
import type { AskerFacts } from "./policy.ts";
import { asArray, asRecord, type Fetch, readText, str } from "../tools/http.ts";

// Everything the token agent says to Rocket.Chat goes through this one narrow
// interface: REST with the bot's personal access token, which only
// service/consumers/rocketchat-token.ts attaches, and the live connection
// (ddp.ts). A later move to MCP or a core-team API changes only an
// implementation of RocketChatTransport. Nothing here logs; errors carry an
// HTTP status and Rocket.Chat's fixed error type, never a body or the token.

/** A message as REST and the live stream return it, reduced to the fields the engine reads. */
export interface RcMessage {
  _id: string;
  rid: string;
  tmid?: string | undefined;
  /** A system message's type; an ordinary message has none. */
  t?: string | undefined;
  msg: string;
  /** Milliseconds since the epoch, from `ts` in either of its wire forms. */
  ts: number;
  u: { _id: string; username: string };
  mentions: { _id: string; username?: string | undefined }[];
  files: { _id: string; name: string; type: string; size?: number | undefined }[];
  /** Each file's download path, by file id, from the message's attachments: only a canonical one (canonicalFilePath). */
  links: Record<string, string>;
  /** Posted by a bot or an integration (the message's `bot` field or an alias), as a room read reports it. */
  integration?: true | undefined;
  /** When the message was last edited (milliseconds since the epoch), and by whom: set on any edited message. */
  editedAt?: number | undefined; editedBy?: string | undefined;
}

export interface Subscription { rid: string; t: string }

/** A UiKit block, as Rocket.Chat stores it on a message. */
export type Block = Record<string, unknown>;

/** Any REST or live call refused with 401: the token was revoked, or the user deactivated (spike row 12). */
export class TokenRefused extends Error {
  constructor() { super("token-refused"); this.name = "TokenRefused"; }
}

export class RocketChatError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, code?: string) {
    super(`rocketchat-${String(status)}${code === undefined ? "" : `-${code}`}`);
    this.name = "RocketChatError";
    this.status = status;
    this.code = code;
  }
}

export interface RocketChatTransport {
  me(): Promise<{ userId: string; username: string }>;
  openDirect(username: string): Promise<string>;
  subscriptions(): Promise<Subscription[]>;
  /** Messages created or changed in a room since `since` (chat.syncMessages). */
  syncMessages(roomId: string, since: Date): Promise<RcMessage[]>;
  getMessage(messageId: string): Promise<RcMessage | undefined>;
  /** One page of a thread's replies, newest first, from `offset`, and how many records the page held before parsing. */
  threadMessages(threadId: string, count: number, offset?: number): Promise<{ messages: RcMessage[]; raw: number }>;
  /** A room's whole record by id or by name (rooms.info), for the room fence (room-read.ts); undefined when the bot may not see it. */
  room(query: { roomId: string } | { roomName: string }): Promise<Record<string, unknown> | undefined>;
  /** The server's version string from GET /api/info (no /api/v1), as the app's compatibility gate reads it; undefined when it names none. */
  serverVersion(): Promise<string | undefined>;
  /** One page of a channel's or private group's messages, newest first, thread replies included (channels.history or groups.history). */
  history(roomId: string, roomType: "c" | "p", count: number, offset: number): Promise<RcMessage[]>;
  /** The user's roles (undefined when the read carries none), type, federation and whether the account is active; undefined when there is no such user. */
  userInfo(userId: string): Promise<AskerFacts | undefined>;
  /** A room's type and, for a DM, its members' ids (rooms.info); undefined when the bot may not see the room. */
  roomInfo(roomId: string): Promise<{ t: string; uids: string[] } | undefined>;
  /** Whether a person is a member of a channel or private group now (channels.members or groups.members, by username). */
  isMember(roomId: string, roomType: "c" | "p", user: { id: string; username: string }): Promise<boolean>;
  /** chat.sendMessage, which keeps UiKit blocks (chat.postMessage refuses them, spike row 5); URLs are neither parsed nor previewed. */
  send(message: { id?: string; rid: string; tmid?: string | undefined; msg: string; blocks?: Block[] | undefined }): Promise<{ id: string }>;
  update(edit: { roomId: string; msgId: string; text: string }): Promise<void>;
  /** A file's bytes through its canonical download path for that file; the read stops as soon as it passes maxBytes. */
  download(path: string, maxBytes: number, fileId: string): Promise<Uint8Array>;
  /** rooms.media then rooms.mediaConfirm: a file posted into a room or thread. */
  upload(roomId: string, file: { name: string; type: string; bytes: Uint8Array }, message: { tmid?: string | undefined; msg?: string | undefined }): Promise<{ id: string }>;
  /**
   * The same transport, with every REST call also cancelled when `signal` aborts: a turn's stop ends its calls at once.
   * A request the server already took may still commit; cancelling it only stops the engine from waiting for it.
   */
  withSignal(signal: AbortSignal): RocketChatTransport;
}

const rcCode = (value: unknown): string | undefined => typeof value === "string" && /^[a-z][a-z0-9-]{1,40}$/.test(value) ? value : undefined;
const maxJsonBytes = 4 * 1024 * 1024;
const fileIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
// A name segment as encodeURIComponent writes it: unreserved and sub-delimiter characters, and %XX escapes.
const fileNamePattern = /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2}){1,512}$/;
// No escape may decode to a dot, a slash, a backslash or a control character: a traversal or a cut written in escapes.
const refusedEscape = /%(?:2e|2f|5c|[01][0-9a-f]|7f)/i;

/**
 * Whether `path` is exactly /file-upload/<fileId>/<name> for this file: no dot segment, empty segment, backslash,
 * traversal or control escape, query or fragment. Anything else is never fetched with the bot's token.
 */
export function canonicalFilePath(path: string, fileId: string): boolean {
  const parts = path.split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "file-upload" || parts[2] !== fileId || !fileIdPattern.test(fileId)) return false;
  const name = parts[3] ?? "";
  return fileNamePattern.test(name) && !refusedEscape.test(name) && name !== "." && name !== "..";
}

/** A time in either wire form: an ISO string (REST) or `{ $date }` (the stream); NaN for anything else. */
const wireTime = (raw: unknown): number => typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" ? raw : Number(asRecord(raw)["$date"]);

/** A message from REST or the stream, or undefined when it lacks an id, room, author or time. */
export function toMessage(value: unknown): RcMessage | undefined {
  const record = asRecord(value);
  const user = asRecord(record["u"]);
  const id = str(record["_id"]), rid = str(record["rid"]), userId = str(user["_id"]), username = str(user["username"]);
  const ts = wireTime(record["ts"]);
  if (id === undefined || rid === undefined || userId === undefined || username === undefined || !Number.isFinite(ts)) return undefined;
  const links: Record<string, string> = {};
  const files = asArray(record["files"]).flatMap((file) => {
    const fileId = str(file["_id"]);
    return fileId === undefined ? [] : [{ _id: fileId, name: str(file["name"]) ?? "", type: str(file["type"]) ?? "", ...(typeof file["size"] === "number" ? { size: file["size"] } : {}) }];
  });
  for (const attachment of asArray(record["attachments"])) {
    const link = str(attachment["title_link"]);
    const fileId = link?.split("/")[2];
    if (link !== undefined && fileId !== undefined && canonicalFilePath(link, fileId) && files.some((file) => file._id === fileId)) links[fileId] = link;
  }
  return {
    _id: id, rid, ts, msg: str(record["msg"]) ?? "", u: { _id: userId, username },
    ...(str(record["tmid"]) === undefined ? {} : { tmid: str(record["tmid"]) }),
    ...(str(record["t"]) === undefined ? {} : { t: str(record["t"]) }),
    mentions: asArray(record["mentions"]).flatMap((mention) => {
      const mentionId = str(mention["_id"]);
      return mentionId === undefined ? [] : [{ _id: mentionId, username: str(mention["username"]) }];
    }),
    files, links,
    ...((record["bot"] !== undefined && record["bot"] !== null && record["bot"] !== false) || (str(record["alias"]) ?? "") !== "" ? { integration: true as const } : {}),
    ...(record["editedAt"] === undefined || record["editedAt"] === null ? {} : { editedAt: wireTime(record["editedAt"]), editedBy: str(asRecord(record["editedBy"])["_id"]) ?? "" }),
  };
}

/**
 * One person's account for the personal-token leaver sweep, read with `users.info`. `gone` only on the exact answer
 * Rocket.Chat gives for a missing user (`API.v1.failure('User not found.')`: a 400 with `{ success: false, error:
 * "User not found." }`, RocketChat/Rocket.Chat apps/meteor/server/api/v1/users.ts), accepted on a 404 too; `inactive`
 * only on an explicit `active: false`. Anything else throws, so the sweep keeps that person's rows: an empty or other
 * body, a missing `active` field, another error, a 401 (TokenRefused) or a record for someone else.
 */
export async function readAccountStatus(options: { baseUrl: string; fetch: Fetch; timeoutMs?: number; signal?: AbortSignal | undefined }, userId: string): Promise<"active" | "inactive" | "gone"> {
  const query = new URLSearchParams({ userId }).toString();
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const response = await options.fetch(`${options.baseUrl.replace(/\/$/, "")}/api/v1/users.info?${query}`, { redirect: "error", signal });
  if (response.status === 401) {
    await response.body?.cancel();
    throw new TokenRefused();
  }
  const text = await readText(response, "Rocket.Chat", maxJsonBytes);
  let body: Record<string, unknown>;
  try { body = asRecord(JSON.parse(text)); } catch { body = {}; }
  if ((response.status === 400 || response.status === 404) && body["success"] === false && body["error"] === "User not found.") return "gone";
  if (!response.ok || body["success"] === false) throw new RocketChatError(response.status, rcCode(body["errorType"]) ?? rcCode(body["error"]));
  const user = asRecord(body["user"]);
  if (user["_id"] !== userId) throw new RocketChatError(response.status, "no-user");
  if (user["active"] === false) return "inactive";
  if (user["active"] === true) return "active";
  throw new RocketChatError(response.status, "active-unknown");
}

/** The REST half of the transport, over the credentialed fetch of service/consumers/rocketchat-token.ts. */
export function restTransport(options: { baseUrl: string; fetch: Fetch; timeoutMs?: number; signal?: AbortSignal }): RocketChatTransport {
  const base = options.baseUrl.replace(/\/$/, "");
  const timeoutMs = options.timeoutMs ?? 20_000;
  const outer = options.signal;
  const signal = (): AbortSignal => outer === undefined ? AbortSignal.timeout(timeoutMs) : AbortSignal.any([outer, AbortSignal.timeout(timeoutMs)]);
  const respond = async (response: Response): Promise<Record<string, unknown>> => {
    if (response.status === 401) {
      await response.body?.cancel();
      throw new TokenRefused();
    }
    const text = await readText(response, "Rocket.Chat", maxJsonBytes);
    let body: Record<string, unknown>;
    try { body = asRecord(JSON.parse(text)); } catch { body = {}; }
    if (!response.ok || body["success"] === false) throw new RocketChatError(response.status, rcCode(body["errorType"]) ?? rcCode(body["error"]));
    return body;
  };
  const get = async (path: string, query: Record<string, string>): Promise<Record<string, unknown>> =>
    respond(await options.fetch(`${base}/api/v1/${path}?${new URLSearchParams(query).toString()}`, { redirect: "error", signal: signal() }));
  const post = async (path: string, body: unknown): Promise<Record<string, unknown>> =>
    respond(await options.fetch(`${base}/api/v1/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: signal() }));
  const messages = (value: unknown): RcMessage[] => asArray(value).flatMap((item) => toMessage(item) ?? []);
  return {
    async me() {
      const body = await get("me", {});
      const userId = str(body["_id"]), username = str(body["username"]);
      if (userId === undefined || username === undefined) throw new RocketChatError(200, "no-user");
      return { userId, username };
    },
    async openDirect(username) {
      const room = asRecord((await post("im.create", { username }))["room"]);
      const id = str(room["_id"]);
      if (!id) throw new RocketChatError(200, "no-room");
      return id;
    },
    async subscriptions() {
      const body = await get("subscriptions.get", {});
      return asArray(body["update"]).flatMap((row) => {
        const rid = str(row["rid"]), t = str(row["t"]);
        return rid === undefined || t === undefined ? [] : [{ rid, t }];
      });
    },
    async syncMessages(roomId, since) {
      const body = await get("chat.syncMessages", { roomId, lastUpdate: since.toISOString() });
      return messages(asRecord(body["result"])["updated"]);
    },
    async getMessage(messageId) {
      try {
        return toMessage((await get("chat.getMessage", { msgId: messageId }))["message"]);
      } catch (error) {
        if (error instanceof RocketChatError && (error.status === 400 || error.status === 404)) return undefined;
        throw error;
      }
    },
    async threadMessages(threadId, count, offset = 0) {
      const raw = (await get("chat.getThreadMessages", { tmid: threadId, count: String(count), offset: String(offset), sort: JSON.stringify({ ts: -1 }) }))["messages"];
      return { messages: messages(raw), raw: Array.isArray(raw) ? raw.length : 0 };
    },
    async room(query) {
      try {
        const room = asRecord((await get("rooms.info", "roomId" in query ? { roomId: query.roomId } : { roomName: query.roomName }))["room"]);
        return str(room["_id"]) === undefined ? undefined : room;
      } catch (error) {
        if (error instanceof RocketChatError && (error.status === 400 || error.status === 403 || error.status === 404)) return undefined;
        throw error;
      }
    },
    async serverVersion() {
      const body = await respond(await options.fetch(`${base}/api/info`, { redirect: "error", signal: signal() }));
      return str(body["version"]) ?? str(asRecord(body["info"])["version"]);
    },
    async history(roomId, roomType, count, offset) {
      const query = { roomId, count: String(count), offset: String(offset), showThreadMessages: "true" };
      return messages((await get(roomType === "c" ? "channels.history" : "groups.history", query))["messages"]);
    },
    async userInfo(userId) {
      try {
        const user = asRecord((await get("users.info", { userId }))["user"]);
        const id = str(user["_id"]);
        if (id === undefined) return undefined;
        // A bot token reads another person's roles only with view-full-other-user-info: absent stays undefined, never [].
        const roles = Array.isArray(user["roles"]) ? user["roles"].filter((role): role is string => typeof role === "string") : undefined;
        const username = str(user["username"]) ?? "";
        // Only an explicit true is active: a record without the field is treated as a deactivated account.
        return { id, username, roles, type: str(user["type"]) ?? "unknown", active: user["active"] === true, federated: user["federated"] === true || username.includes(":") };
      } catch (error) {
        if (error instanceof RocketChatError && (error.status === 400 || error.status === 404)) return undefined;
        throw error;
      }
    },
    async roomInfo(roomId) {
      try {
        const room = asRecord((await get("rooms.info", { roomId }))["room"]);
        const t = str(room["t"]);
        if (t === undefined) return undefined;
        return { t, uids: Array.isArray(room["uids"]) ? room["uids"].filter((id): id is string => typeof id === "string") : [] };
      } catch (error) {
        if (error instanceof RocketChatError && (error.status === 400 || error.status === 403 || error.status === 404)) return undefined;
        throw error;
      }
    },
    async isMember(roomId, roomType, user) {
      // Filtered by username, then matched by id: a filter is a search, never proof on its own.
      const pageSize = 100;
      for (let offset = 0; offset < 50 * pageSize; offset += pageSize) {
        const page = asArray((await get(roomType === "c" ? "channels.members" : "groups.members", { roomId, filter: user.username, count: String(pageSize), offset: String(offset) }))["members"]);
        if (page.some((member) => str(member["_id"]) === user.id)) return true;
        if (page.length < pageSize) return false;
      }
      return false;
    },
    async send(message) {
      const body = await post("chat.sendMessage", { message: { _id: message.id ?? randomUUID().replaceAll("-", "").slice(0, 17), rid: message.rid, ...(message.tmid === undefined ? {} : { tmid: message.tmid }), msg: message.msg, ...(message.blocks === undefined ? {} : { blocks: message.blocks }), parseUrls: false }, previewUrls: [] });
      const id = str(asRecord(body["message"])["_id"]);
      if (id === undefined) throw new RocketChatError(200, "no-message");
      return { id };
    },
    async update(edit) {
      await post("chat.update", { roomId: edit.roomId, msgId: edit.msgId, text: edit.text, previewUrls: [] });
    },
    async download(path, maxBytes, fileId) {
      if (!canonicalFilePath(path, fileId)) throw new RocketChatError(400, "not-a-file-path");
      // Its own abort, so a file past the cap stops arriving at once, whatever its content-length says.
      const stop = new AbortController();
      const response = await options.fetch(`${base}${path}`, { redirect: "error", signal: AbortSignal.any([signal(), stop.signal]) });
      const refuse = async (error: Error): Promise<never> => { stop.abort(); await response.body?.cancel().catch(() => undefined); throw error; };
      if (response.status === 401) return refuse(new TokenRefused());
      if (!response.ok) return refuse(new RocketChatError(response.status));
      if (Number(response.headers.get("content-length") ?? "0") > maxBytes) return refuse(new RocketChatError(413, "file-too-large"));
      const reader = response.body?.getReader();
      if (reader === undefined) return new Uint8Array(0);
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return new Uint8Array(Buffer.concat(chunks));
          total += value.byteLength;
          if (total > maxBytes) { stop.abort(); throw new RocketChatError(413, "file-too-large"); }
          chunks.push(value);
        }
      } finally {
        // Whatever ends the read, a cap, a failed chunk or a stop, the body is cancelled and its lock let go.
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
    async upload(roomId, file, message) {
      const form = new FormData();
      form.append("file", new Blob([Buffer.from(file.bytes)], { type: file.type }), file.name);
      const uploaded = await respond(await options.fetch(`${base}/api/v1/rooms.media/${encodeURIComponent(roomId)}`, { method: "POST", body: form, redirect: "error", signal: signal() }));
      const fileId = str(asRecord(uploaded["file"])["_id"]);
      if (fileId === undefined) throw new RocketChatError(200, "no-file");
      const confirmed = await post(`rooms.mediaConfirm/${encodeURIComponent(roomId)}/${encodeURIComponent(fileId)}`, { ...(message.tmid === undefined ? {} : { tmid: message.tmid }), ...(message.msg === undefined ? {} : { msg: message.msg }) });
      const id = str(asRecord(confirmed["message"])["_id"]);
      if (id === undefined) throw new RocketChatError(200, "no-message");
      return { id };
    },
    withSignal: (turn) => restTransport({ ...options, signal: outer === undefined ? turn : AbortSignal.any([outer, turn]) }),
  };
}
