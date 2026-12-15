import type { RoomCallbackRequest } from "../contract/callbacks.ts";
import type { RoomSkipReason, RoomStopReason } from "../tools/rocketchat.ts";
import { shapesForMatch } from "../tools/source-text.ts";
import type { TokenAgent } from "./model.ts";
import { isRoomListRestricted } from "./policy.ts";
import { type RcMessage, type RocketChatTransport, TokenRefused } from "./transport.ts";

// rocketchat_room_read and rocketchat_room_search through the bot's token
// (scoped-read.ts), with the room fence of ADR 0030, ADR 0053 and ADR 0069 that
// the app keeps in rc-app/src/rooms.ts. The room comes from the model, so it is
// read only when every check passes, fresh on each call: it is one of the rooms
// the agent works in now (its record's roomIds); it is a public channel (a
// private group answers not_listed, so no caller learns which private groups are
// listed, as ADR 0053 Rule 2 does while private reading is off, and ADR 0069
// keeps page agents' listed-room reads public); never a DM, a team's room, a room
// with ABAC attributes, a federated or encrypted room; the bot is a member of it
// now; and the server is a Rocket.Chat version listed as carrying the team,
// ABAC, federation and encryption fields on rooms.info, so their absence means
// clear. Any other server, or one whose version cannot be read, answers
// metadata_unknown before history. A refusal is an answer with a fixed reason,
// as the app gives it, so the tool's coverage note says why. Every awaited call
// shares one deadline; each scan stops at the age floor, the call's message
// budget or the time limit, and says where it stopped. When the answer itself
// stops, the read throws that stop instead of any refusal or partial result.

/** Below the tool's 20 s wait, as the app's inner deadline is (rc-app/src/rooms.ts). */
export const roomScanDeadlineMs = 12_000;
/** ADR 0053 and ADR 0069 safe defaults: no message older than 365 days, at most 2,000 scanned per room call. */
export const roomScanMaxAgeDays = 365;
export const roomScanMaxMessages = 2000;
/** The app's built-in list (rc-app/src/settings.ts builtInRoomVerifiedVersions); TOKEN_AGENT_ROOM_VERIFIED_VERSIONS replaces it. */
export const builtInVerifiedVersions: readonly string[] = ["8.9", "9.0", "9.1", "9.2"];
const pageSize = 100;
const dayMs = 86_400_000;
const majorMinor = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const serverVersion = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\.(?:0|[1-9]\d*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** The verified `major.minor` list: the built-in one when `raw` is unset or blank; any malformed entry is a start-up error. */
export function verifiedVersions(raw: string | undefined): readonly string[] {
  const entries = (raw ?? "").split(/[,\n]/).map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (entries.some((entry) => !majorMinor.test(entry))) throw new Error("TOKEN_AGENT_ROOM_VERIFIED_VERSIONS takes major.minor entries, such as 9.2");
  return entries.length === 0 ? builtInVerifiedVersions : [...new Set(entries)];
}

export interface RoomReadDeps {
  /** Bound to the answer's stop signal. */
  transport: RocketChatTransport;
  botId: string;
  /** The live host limit also applies to reads already in progress. */
  roomCeiling?: (() => readonly string[] | undefined) | undefined;
  agent: TokenAgent;
  /** The workspace's web host (AGENT_CORE_ROCKETCHAT_WEB_HOST): a message's permalink names it, so checkAnswer lets it through. */
  webHost: string | undefined;
  /** The answer's stop signal: its abort is a stop, not this call's deadline. */
  signal?: AbortSignal | undefined;
  verifiedVersions?: readonly string[] | undefined;
  now?: () => number;
  deadlineMs?: number;
}

/** A refusal as the app answers it: a fixed reason, and a public room's name only. */
const refuse = (reason: RoomSkipReason | "message_outside_room" | "timeout", name?: string, error?: string): Record<string, unknown> =>
  ({ refused: true, reason, ...(name === undefined ? {} : { publicRoomName: name }), ...(error === undefined ? {} : { error }) });

const text = (value: unknown): string | undefined => typeof value === "string" && value !== "" ? value : undefined;
const flagged = (value: unknown): boolean => value !== undefined && value !== null && value !== false;

/** The room the selector names, by id or name (`#name` by name only); an id of one room and the name of another is neither. */
async function resolve(transport: RocketChatTransport, selector: string): Promise<Record<string, unknown> | undefined> {
  const name = selector.replace(/^#/, "");
  const byName = await transport.room({ roomName: name });
  if (selector.startsWith("#")) return byName;
  const byId = await transport.room({ roomId: name });
  if (byId !== undefined && byName !== undefined && byId["_id"] !== byName["_id"]) return undefined;
  return byId ?? byName;
}

/** Why this room record may not be read, from what a verified server says it is; undefined when nothing refuses it. */
function metadataRefusal(room: Record<string, unknown>): RoomSkipReason | undefined {
  if ((typeof room["teamId"] === "string" && room["teamId"] !== "") || room["teamMain"] === true) return "team_refused";
  const attributes = room["abacAttributes"];
  if (attributes !== undefined && attributes !== null && !Array.isArray(attributes)) return "metadata_unknown";
  if ((Array.isArray(attributes) && attributes.length > 0) || flagged(room["abac"])) return "abac_refused";
  if (room["federated"] === true || "federation" in room || "xmppFederation" in room) return "type_refused";
  const encrypted = room["encrypted"];
  if (encrypted === true) return "type_refused";
  if (encrypted !== undefined && encrypted !== false) return "metadata_unknown";
  return undefined;
}

/** Throws the answer's stop when the answer stopped: a stop is never a refusal, a timeout or partial coverage. */
export function stopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

/** One room read or search for the answer asked in `request.roomId`; a refusal is an answer, as the app's is.
 * An answer that stops meanwhile gets its stop thrown, whatever the read had made of the failed call by then. */
export async function readRoom(deps: RoomReadDeps, request: RoomCallbackRequest): Promise<Record<string, unknown>> {
  let answer: Record<string, unknown>;
  try { answer = await scanRoom(deps, request); }
  catch (error) { stopped(deps.signal); throw error; }
  stopped(deps.signal);
  return answer;
}

async function scanRoom(deps: RoomReadDeps, request: RoomCallbackRequest): Promise<Record<string, unknown>> {
  const now = deps.now ?? Date.now;
  const started = now();
  const deadlineMs = deps.deadlineMs ?? roomScanDeadlineMs;
  const left = (): number => deadlineMs - (now() - started);
  // One deadline for every awaited call of this room call, beside the answer's own stop.
  const deadline = AbortSignal.timeout(deadlineMs);
  const transport = deps.transport.withSignal(deps.signal === undefined ? deadline : AbortSignal.any([deps.signal, deadline]));
  const timedOut = (): boolean => deadline.aborted && deps.signal?.aborted !== true;
  const restricted = isRoomListRestricted(deps.agent.roomScope);
  const listed = deps.agent.roomScope.roomIds;
  let id: string, name: string, around: string | undefined;
  try {
    if (deps.agent.roomScope.mode === "dm_only") return refuse("not_listed");
    const found = await resolve(transport, request.sourceRoom);
    const foundId = text(found?.["_id"]);
    if (found === undefined || foundId === undefined || deps.roomCeiling?.()?.includes(foundId) === false || (restricted && !listed.includes(foundId))) return refuse("not_listed");
    id = foundId;
    const type = text(found["t"]), foundName = text(found["name"]);
    if (type === undefined) return refuse("metadata_unknown");
    // A private group answers as unlisted, from anywhere, before anything else about it is read.
    if (type === "p") return refuse("not_listed");
    if (type !== "c") return refuse("type_refused");
    if (foundName === undefined) return refuse("metadata_unknown");
    name = foundName;
    // The compatibility gate: absent metadata means clear only on a server verified to send it.
    // A version that fails to arrive is unknown, as one that names no verified major.minor; a hang is the deadline's.
    const reported = await transport.serverVersion().catch((error: unknown) => { if (error instanceof TokenRefused || timedOut() || deps.signal?.aborted === true) throw error; return undefined; });
    const version = serverVersion.exec(reported?.trim() ?? "")?.[1];
    if (version === undefined || !(deps.verifiedVersions ?? builtInVerifiedVersions).includes(version)) return refuse("metadata_unknown", name);
    const refused = metadataRefusal(found);
    if (refused !== undefined) return refuse(refused, name);
    if (!(await transport.subscriptions()).some((row) => row.rid === id)) return refuse("bot_not_member", name);
    if (request.mode === "read" && request.aroundMessageId !== undefined) {
      const target = await transport.getMessage(request.aroundMessageId);
      if (target?.rid !== id || target.t !== undefined) return refuse("message_outside_room", undefined, "The requested message does not belong to that listed room.");
      around = target._id;
    }
  } catch (error) {
    stopped(deps.signal);
    if (error instanceof TokenRefused || !timedOut()) throw error;
    return refuse("timeout");
  }
  stopped(deps.signal);

  const sinceMs = request.mode === "search" && request.since !== undefined ? Date.parse(request.since) : undefined;
  const since = sinceMs !== undefined && Number.isFinite(sinceMs) ? sinceMs : undefined;
  // `since` only narrows: nothing older than the age floor is read in either mode.
  const floor = Math.max(started - roomScanMaxAgeDays * dayMs, since ?? -Infinity);
  const result = (messages: Record<string, unknown>[], scanned: number, oldest: number | undefined, stopReason: RoomStopReason) => ({
    room: { id, name, type: "c" }, messages,
    coverage: { scanned, returned: messages.length, oldestAt: oldest === undefined ? null : new Date(oldest).toISOString(), since: since === undefined ? null : new Date(since).toISOString(), stopReason },
  });
  const format = (message: RcMessage) => ({
    id: message._id, ...(message.tmid === undefined ? {} : { threadId: message.tmid }), author: message.u.username,
    isBot: message.u._id === deps.botId || message.integration === true, isIntegration: message.integration === true,
    createdAt: new Date(message.ts).toISOString(),
    ...(deps.webHost === undefined ? {} : { permalink: `https://${deps.webHost}/channel/${encodeURIComponent(name)}?msg=${encodeURIComponent(message._id)}` }),
    text: message.msg,
  });

  const terms = request.mode === "search" ? request.terms.map((term) => term.toLowerCase()) : [];
  const author = request.mode === "search" ? request.author?.toLowerCase() : undefined;
  // A search term is matched against the message's text with its secret shapes redacted, as the tool returns it, so a
  // term that matches only inside a secret finds nothing (ADR 0035, pre-cut boundary). A message over 1 MiB takes the
  // heavy slot for that pass, matching or not, and a full queue ends the search with Error(sourceBusy). The tool
  // redacts each returned message whole again, with the registered-value check, before it cuts it.
  const matches = async (message: RcMessage): Promise<boolean> => {
    if (request.mode === "read") return true;
    if (author !== undefined && message.u.username.toLowerCase() !== author) return false;
    const shown = (await shapesForMatch(message.msg)).toLowerCase();
    return terms.every((term) => shown.includes(term));
  };
  const maxScan = Math.min(request.maxMessages, roomScanMaxMessages);
  const before = Math.floor((request.limit - 1) / 2);
  const kept: Record<string, unknown>[] = [];
  const newer: Record<string, unknown>[] = [];
  let [scanned, offset, reached] = [0, 0, false];
  let oldest: number | undefined;
  let stopReason: RoomStopReason = "end_of_history";
  const take = async (message: RcMessage): Promise<boolean> => {
    // Literal terms only: `includes`, never a pattern built from what the model wrote.
    if (around === undefined) { if (await matches(message)) kept.push(format(message)); return kept.length >= request.limit; }
    if (reached) { kept.push(format(message)); return kept.length >= request.limit; }
    if (message._id !== around) { newer.push(format(message)); if (newer.length > before) newer.shift(); return false; }
    reached = true;
    kept.push(...newer, format(message));
    return kept.length >= request.limit;
  };
  scan: while (scanned < maxScan) {
    stopped(deps.signal);
    if (deps.roomCeiling?.()?.includes(id) === false) return refuse("not_listed");
    if (left() <= 0 || timedOut()) { stopReason = "time"; break; }
    const want = Math.min(pageSize, maxScan - scanned);
    let page: RcMessage[];
    try {
      page = await transport.history(id, "c", want, offset);
    } catch (error) {
      stopped(deps.signal);
      if (error instanceof TokenRefused) throw error;
      stopReason = timedOut() || left() <= 0 ? "time" : "error";
      break;
    }
    if (page.length === 0) break;
    for (const message of page) {
      if (message.ts < floor) { stopReason = "floor"; break scan; }
      scanned += 1;
      oldest = oldest === undefined ? message.ts : Math.min(oldest, message.ts);
      if (message.rid === id && message.t === undefined && await take(message)) { stopReason = "count"; break scan; }
      if (scanned >= maxScan) { stopReason = "count"; break scan; }
    }
    if (page.length < want) break;
    offset += page.length;
  }
  // The app returns what it found around the message, newest first; a read of the newest messages the same.
  if (deps.roomCeiling?.()?.includes(id) === false) return refuse("not_listed");
  return result(kept, scanned, oldest, stopReason);
}
