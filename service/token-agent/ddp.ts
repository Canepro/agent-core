import { asRecord, str } from "../tools/http.ts";
import { type RcMessage, toMessage, TokenRefused } from "./transport.ts";

// The live half of the transport: one Meteor DDP connection logged in with
// `resume: <token>`, subscribed to the bot's own message stream
// (stream-room-messages on __my_messages__), which carries messages from rooms
// the bot can access (rooms it belongs to and, because Rocket.Chat's bot role
// holds view-c-room, every ordinary public channel in the workspace), about
// 0.1 s after they are sent (spike row 1); presence.ts drops unmentioned
// public-channel messages in memory with nothing stored, logged or sent to a
// model. It answers the server's pings and pings the server itself; a
// connection with no answer for two intervals is closed and reported, so the
// presence loop reconnects and catches up. The whole opening (socket, DDP
// connect, login and subscription) has one deadline; a connection that fails
// before it is open throws and never reports closed, so the presence has one
// reconnect owner. Every path out removes the listeners and clears the timers.

/** The part of the WebSocket API the connection uses; the global WebSocket in Node 22, a fake in tests. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number): void;
  addEventListener(type: SocketEvent, listener: SocketListener): void;
  removeEventListener(type: SocketEvent, listener: SocketListener): void;
}
type SocketEvent = "open" | "close" | "error" | "message";
type SocketListener = (event: { data?: unknown; code?: number }) => void;
export type SocketFactory = (url: string) => SocketLike;

export interface LiveHandlers {
  /** A message from a room the bot can access (its own rooms and public channels via view-c-room), with the room's type from the stream (c, p, d, ...); presence.ts drops unmentioned public-channel messages in memory. */
  message(message: RcMessage, roomType: string | undefined): void;
  /** The bot's subscription to `roomId` was added (it joined or was re-added to the room). */
  roomJoined?(roomId: string): void;
  /** The bot's subscription to `roomId` was removed (it left or was removed from the room). */
  roomLeft?(roomId: string): void;
  /** An open connection ended: closed by the server or the network, or silent too long. Called at most once, never for one that failed to open. */
  closed(reason: "closed" | "silent"): void;
}

export interface Live { close(): void }

const callTimeoutMs = 20_000;

/** Opens the connection, logs in and subscribes; refuses with TokenRefused when the server refuses the token. */
export async function openLive(options: { url: string; /** The login's parameters, from service/consumers/rocketchat-token.ts. */ login: () => unknown[]; socket: SocketFactory; pingMs?: number; /** The deadline for the whole opening. */ handshakeMs?: number; log?: (line: Record<string, unknown>) => void }, handlers: LiveHandlers): Promise<Live> {
  const pingMs = options.pingMs ?? 25_000;
  const wsUrl = `${options.url.replace(/\/$/, "").replace(/^http/, "ws")}/websocket`;
  const ws = options.socket(wsUrl);
  const pending = new Map<string, { resolve: (reply: Record<string, unknown>) => void; timeout: NodeJS.Timeout }>();
  const listeners: [SocketEvent, SocketListener][] = [];
  let next = 1;
  let ended = false;
  let open = false;
  let heard = Date.now();
  let timer: NodeJS.Timeout | undefined = undefined;
  let failOpening: (() => void) | undefined;
  const handshake = setTimeout(() => { failOpening?.(); }, options.handshakeMs ?? callTimeoutMs);
  handshake.unref();
  const end = (reason: "closed" | "silent") => {
    if (ended) return;
    ended = true;
    clearInterval(timer);
    clearTimeout(handshake);
    for (const [type, listener] of listeners.splice(0)) ws.removeEventListener(type, listener);
    for (const waiting of pending.values()) { clearTimeout(waiting.timeout); waiting.resolve({ msg: "closed" }); }
    pending.clear();
    ws.close();
    if (open) handlers.closed(reason);
  };
  const listen = (type: SocketEvent, listener: SocketListener): void => { listeners.push([type, listener]); ws.addEventListener(type, listener); };
  const send = (frame: Record<string, unknown>) => { ws.send(JSON.stringify(frame)); };
  const request = (frame: Record<string, unknown>, key: string): Promise<Record<string, unknown>> => new Promise((resolve) => {
    if (ended) { resolve({ msg: "closed" }); return; }
    const timeout = setTimeout(() => { pending.delete(key); resolve({ msg: "timeout" }); }, callTimeoutMs);
    pending.set(key, { resolve: (reply) => { clearTimeout(timeout); resolve(reply); }, timeout });
    send(frame);
  });
  /** Ends a connection that never opened and throws: the caller owns the retry, so closed() is not called. */
  const fail = (code: string): never => { end("closed"); throw new Error(code); };
  const connected = new Promise<boolean>((resolve) => {
    failOpening = () => { resolve(false); end("closed"); };
    listen("open", () => { send({ msg: "connect", version: "1", support: ["1"] }); });
    listen("error", () => { resolve(false); end("closed"); });
    listen("close", () => { resolve(false); end("closed"); });
    listen("message", (event) => {
      heard = Date.now();
      let frame: Record<string, unknown>;
      try { frame = asRecord(JSON.parse(String(event.data))); } catch { return; }
      const kind = frame["msg"];
      if (kind === "ping") { send({ msg: "pong", ...(frame["id"] === undefined ? {} : { id: frame["id"] }) }); return; }
      if (kind === "connected") { resolve(true); return; }
      const key = str(frame["id"]) ?? (Array.isArray(frame["subs"]) ? str(frame["subs"][0]) : undefined);
      if ((kind === "result" || kind === "ready" || kind === "nosub") && key !== undefined) {
        const waiting = pending.get(key);
        pending.delete(key);
        waiting?.resolve(frame);
        return;
      }
      if (kind === "changed" && frame["collection"] === "stream-room-messages") {
        const args = asRecord(frame["fields"])["args"];
        if (!Array.isArray(args)) return;
        const message = toMessage(args[0]);
        if (message !== undefined) handlers.message(message, str(asRecord(args[1])["roomType"]));
      } else if (kind === "changed" && frame["collection"] === "stream-notify-user") {
        const args = asRecord(frame["fields"])["args"];
        if (!Array.isArray(args)) return;
        const rid = str(asRecord(args[1])["rid"]);
        if (rid !== undefined && args[0] === "removed") handlers.roomLeft?.(rid);
        else if (rid !== undefined && args[0] === "inserted") handlers.roomJoined?.(rid);
      }
    });
  });
  if (!await connected) fail("live-connect-failed");
  const login = await request({ msg: "method", method: "login", id: String(next), params: options.login() }, String(next++));
  if (login["error"] !== undefined) {
    end("closed");
    // Meteor answers a revoked or expired resume token with 403 "You've been logged out by the server."
    const error = asRecord(login["error"]);
    if (error["error"] === 403 || error["error"] === 401 || error["error"] === "403") throw new TokenRefused();
    throw new Error("live-login-failed");
  }
  if (login["msg"] !== "result") fail("live-login-failed");
  const userId = str(asRecord(login["result"])["id"]);
  const subId = `s${String(next++)}`;
  const sub = await request({ msg: "sub", id: subId, name: "stream-room-messages", params: ["__my_messages__", { useCollection: false, args: [] }] }, subId);
  if (sub["msg"] !== "ready") fail("live-subscribe-failed");
  if (userId !== undefined) {
    // Best-effort subscription for room removals; if unavailable, log once and rely on per-event membership checks.
    const subChangedId = `s${String(next)}`;
    const subChanged = await request({ msg: "sub", id: subChangedId, name: "stream-notify-user", params: [`${userId}/subscriptions-changed`, false] }, subChangedId);
    if (subChanged["msg"] !== "ready") options.log?.({ event: "token-agent-subscriptions-stream-unavailable", reason: str(subChanged["msg"]) ?? "unknown" });
  } else {
    options.log?.({ event: "token-agent-subscriptions-stream-unavailable", reason: "no-user-id" });
  }
  // A handshake deadline during any step above ended the connection, which answers every request "closed".
  clearTimeout(handshake);
  open = true;
  timer = setInterval(() => {
    if (Date.now() - heard > 2 * pingMs) { end("silent"); return; }
    send({ msg: "ping" });
  }, pingMs);
  timer.unref();
  return { close() { end("closed"); } };
}
