import { describe, expect, it, vi } from "vitest";
import type { RoomCallbackRequest } from "../contract/callbacks.ts";
import { askedBy, inToolCall, memoryLedger } from "../test/ledger.ts";
import { rocketChatTools } from "../tools/rocketchat.ts";
import { turnScope } from "./authority.ts";
import { parseTokenAgent } from "./model.ts";
import { readRoom } from "./room-read.ts";
import { threadScanCap, tokenScopedRead } from "./scoped-read.ts";
import { canonicalFilePath, RocketChatError, restTransport } from "./transport.ts";

// The token route's thread, file and room reads at the REST boundary: the real transport and scoped reader over a
// fake Rocket.Chat that honours paging, room records and membership the way the REST API does. Every id, name and
// text is synthetic.

const botId = "bot-1";
const agent = (roomIds: string[]) => parseTokenAgent({
  agentId: "reader", userId: botId, username: "reader-bot", ownerUserId: "owner-1", status: "active", tokenState: "present",
  roomScope: { mode: "channels_and_dm", roomIds }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "support" },
});
// Thirty days back, so every minute-numbered message sits well inside the 365-day floor whenever the test runs.
const start = Date.now() - 30 * 86_400_000;
const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
const message = (id: string, rid: string, minute: number, msg: string, extra: Record<string, unknown> = {}) => ({ _id: id, rid, msg, ts: at(minute), u: { _id: "u-1", username: "asker.one" }, ...extra });
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function workspace() {
  const rooms = new Map<string, Record<string, unknown>>();
  const history = new Map<string, ReturnType<typeof message>[]>();
  const messages = new Map<string, ReturnType<typeof message>>();
  const joined = new Set<string>();
  const calls: string[] = [];
  // What /api/info answers (a version string, or a status), the paths that hang until their signal aborts, and a hook
  // run before each thread page is served.
  const control: { info: string | number; hang: Set<string>; beforeThreadPage?: (offset: number) => void } = { info: "9.2.1", hang: new Set() };
  const fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace(/^\/api\/v1\//, "");
    const q = (name: string) => url.searchParams.get(name) ?? "";
    calls.push(path);
    const ok = (body: Record<string, unknown>) => Promise.resolve(Response.json({ ...body, success: true }));
    const page = <T>(list: T[]) => list.slice(Number(q("offset")), Number(q("offset")) + Number(q("count")));
    if (control.hang.has(path)) return new Promise((_resolve, reject) => { init?.signal?.addEventListener("abort", () => { reject(init.signal?.reason as Error); }, { once: true }); });
    if (path === "/api/info") return typeof control.info === "number" ? Promise.resolve(new Response("", { status: control.info })) : ok({ version: control.info });
    if (path === "rooms.info") {
      const room = q("roomId") !== "" ? rooms.get(q("roomId")) : [...rooms.values()].find((one) => one["name"] === q("roomName"));
      return room === undefined ? Promise.resolve(Response.json({ success: false }, { status: 400 })) : ok({ room });
    }
    if (path === "subscriptions.get") return ok({ update: [...joined].map((rid) => ({ rid, t: rooms.get(rid)?.["t"] ?? "c" })) });
    if (path === "channels.history" || path === "groups.history") return ok({ messages: page([...history.get(q("roomId")) ?? []].sort((a, b) => b.ts.localeCompare(a.ts))) });
    if (path === "chat.getMessage") { const found = messages.get(q("msgId")); return found === undefined ? Promise.resolve(Response.json({ success: false }, { status: 400 })) : ok({ message: found }); }
    if (path === "chat.getThreadMessages") {
      expect(q("sort")).toBe(JSON.stringify({ ts: -1 }));
      control.beforeThreadPage?.(Number(q("offset")));
      return ok({ messages: page([...messages.values()].filter((one) => (one as Record<string, unknown>)["tmid"] === q("tmid")).sort((a, b) => b.ts.localeCompare(a.ts))) });
    }
    return Promise.resolve(Response.json({ success: false }, { status: 404 }));
  };
  const room = (id: string, fields: Record<string, unknown>, member = true) => {
    rooms.set(id, { _id: id, ...fields });
    if (member) joined.add(id);
  };
  const post = (one: ReturnType<typeof message>) => { messages.set(one._id, one); history.set(one.rid, [...history.get(one.rid) ?? [], one]); return one; };
  return { fetch, room, post, calls, control };
}

function reader(rc: ReturnType<typeof workspace>, roomIds: string[]) {
  const read = tokenScopedRead({ transport: restTransport({ baseUrl: "http://rc.invalid", fetch: rc.fetch }), botId, allowed: () => Promise.resolve(undefined), agent: () => agent(roomIds), webHost: "chat.example.test", onTokenRefused: () => undefined });
  const inTurn = <T>(roomId: string, work: () => Promise<T>, signal = new AbortController().signal) => turnScope.run({ userId: "u-1", roomId, signal }, work);
  return { read, inTurn };
}

describe("file downloads", () => {
  it("stops a download at the byte cap whatever content-length says, and never fetches a non-canonical path", async () => {
    let pulled = 0;
    const stream = (length?: string) => () => Promise.resolve(new Response(new ReadableStream({
      pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1024)); if (pulled > 1000) controller.close(); },
    }), { status: 200, headers: length === undefined ? {} : { "content-length": length } }));
    for (const length of [undefined, "0", "10"]) {
      pulled = 0;
      const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: stream(length) });
      await expect(transport.download("/file-upload/file1/big.log", 4096, "file1")).rejects.toEqual(new RocketChatError(413, "file-too-large"));
      expect(pulled).toBeLessThan(10);
    }
    let fetched = 0;
    const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: () => { fetched += 1; return Promise.resolve(new Response("x")); } });
    for (const path of ["/file-upload/file1/../x", "/file-upload/file1/.", "/file-upload/file1/a%2e%2e", "/file-upload/file1/a%2Fb", "/file-upload/file1/a%5cb",
      "/file-upload/file1/a\\b", "/file-upload//file1/a", "/file-upload/file1//a", "/file-upload/file1/a?x=1", "/file-upload/file1/a#x", "/file-upload/file1/a%0a",
      "/file-upload/file1/a\nb", "/file-upload/other/a.log", "/avatar/file1/a.log"]) {
      expect(canonicalFilePath(path, "file1")).toBe(false);
      await expect(transport.download(path, 4096, "file1")).rejects.toEqual(new RocketChatError(400, "not-a-file-path"));
    }
    expect(fetched).toBe(0);
    expect(await transport.download("/file-upload/file1/report%20one.log", 4096, "file1")).toEqual(new TextEncoder().encode("x"));
  });
});

describe("thread reads", () => {
  it("pages past 100 replies to the newest ones with an accurate total, and says when the cap stops it", async () => {
    const rc = workspace();
    rc.room("chan-1", { t: "c", name: "general" });
    const root = rc.post(message("root", "chan-1", 0, "root"));
    for (let i = 1; i <= 250; i += 1) rc.post(message(`r${String(i)}`, "chan-1", i, `reply ${String(i)}`, { tmid: root._id }));
    const { read, inTurn } = reader(rc, ["chan-1"]);
    const whole = await (await inTurn("chan-1", () => read("thread", { roomId: "chan-1", threadId: "root", limit: 5 }))).json() as Record<string, unknown>;
    expect(whole).toMatchObject({ total: 251, coverage: { complete: true, stopReason: "complete" } });
    expect((whole["messages"] as { id: string }[]).map((one) => one.id)).toEqual(["r246", "r247", "r248", "r249", "r250"]);

    for (let i = 251; i <= threadScanCap + 10; i += 1) rc.post(message(`r${String(i)}`, "chan-1", i, `reply ${String(i)}`, { tmid: root._id }));
    const cut = await (await inTurn("chan-1", () => read("thread", { roomId: "chan-1", threadId: "root", limit: 2 }))).json() as Record<string, unknown>;
    expect(cut).toMatchObject({ partial: true, observedTotal: threadScanCap + 1, coverage: { complete: false, stopReason: "cap", scanned: threadScanCap } });
    expect(cut).not.toHaveProperty("total");
    expect((cut["messages"] as { id: string }[]).map((one) => one.id)).toEqual([`r${String(threadScanCap + 9)}`, `r${String(threadScanCap + 10)}`]);
  });
});

describe("thread replies across shifting pages", () => {
  it("counts a reply repeated by a shifted page once, and orders equal times by id", async () => {
    const rc = workspace();
    rc.room("chan-1", { t: "c", name: "general" });
    const root = rc.post(message("root", "chan-1", 0, "root"));
    for (let i = 1; i <= 147; i += 1) rc.post(message(`r${String(i).padStart(3, "0")}`, "chan-1", i, "reply", { tmid: root._id }));
    // Two replies at one time, posted in the order their ids sort last.
    for (const id of ["tie-b", "tie-a", "tie-c"]) rc.post(message(id, "chan-1", 148, "same time", { tmid: root._id }));
    // A reply arrives between the first and second page: every later offset moves by one, so one reply comes twice.
    rc.control.beforeThreadPage = (offset) => { if (offset === 100) rc.post(message("late", "chan-1", 149, "late reply", { tmid: root._id })); };
    const { read, inTurn } = reader(rc, ["chan-1"]);
    const body = await (await inTurn("chan-1", () => read("thread", { roomId: "chan-1", threadId: "root", limit: 5 }))).json() as Record<string, unknown>;
    // 151 records came over the wire for 150 replies (r051 twice); the late one, newer than the first page, is not seen.
    // Root and 150 replies, each once: 151, never 152.
    expect(body).toMatchObject({ total: 151, coverage: { complete: true, stopReason: "complete", scanned: 151 } });
    expect((body["messages"] as { id: string }[]).map((one) => one.id)).toEqual(["r146", "r147", "tie-a", "tie-b", "tie-c"]);
  });
});

describe("room reads", () => {
  const request = (sourceRoom: string, extra: Partial<RoomCallbackRequest> = {}): RoomCallbackRequest => ({ roomId: "asked-here", mode: "read", sourceRoom, limit: 20, maxMessages: 5000, ...extra } as RoomCallbackRequest);

  it("refuses every room outside the fence with the app's reason, before reading a message", async () => {
    const rc = workspace();
    rc.room("asked-here", { t: "c", name: "asked-here" });
    rc.room("open", { t: "c", name: "open" });
    rc.room("unlisted", { t: "c", name: "unlisted" });
    rc.room("dm", { t: "d" });
    rc.room("team", { t: "c", name: "team-room", teamId: "team-1" });
    rc.room("abac", { t: "c", name: "abac-room", abacAttributes: [{ key: "level", values: ["secret"] }] });
    rc.room("odd", { t: "c", name: "odd-room", abacAttributes: "yes" });
    rc.room("crypt", { t: "p", name: "crypt-room", encrypted: true });
    rc.room("secret", { t: "p", name: "secret-room" });
    rc.room("away", { t: "c", name: "away" }, false);
    const { read, inTurn } = reader(rc, ["asked-here", "open", "dm", "team", "abac", "odd", "crypt", "secret", "away"]);
    const cases: [string, string, string | undefined][] = [
      ["unlisted", "not_listed", undefined], ["#nowhere", "not_listed", undefined], ["dm", "type_refused", undefined], ["team", "team_refused", "team-room"],
      ["#abac-room", "abac_refused", "abac-room"], ["odd", "metadata_unknown", "odd-room"], ["secret", "not_listed", undefined], ["away", "bot_not_member", "away"],
    ];
    for (const [room, reason, publicRoomName] of cases) {
      const body = await (await inTurn("asked-here", () => read("rooms", request(room)))).json() as Record<string, unknown>;
      expect(body).toEqual({ refused: true, reason, ...(publicRoomName === undefined ? {} : { publicRoomName }) });
    }
    // A listed private group answers as unlisted even asked from inside itself, encrypted or not: no private reading.
    for (const group of ["secret", "crypt"]) {
      const inside = reader(rc, [group]);
      expect(await (await inside.inTurn(group, () => inside.read("rooms", { ...request(group), roomId: group }))).json()).toEqual({ refused: true, reason: "not_listed" });
    }
    expect(rc.calls.filter((path) => path.endsWith(".history"))).toEqual([]);
  });

  it("reads no history on a server whose metadata is unverified, and answers timeout when the version check hangs", async () => {
    const rc = workspace();
    // A bare record: on a verified server its absent fields mean clear, on any other they mean nothing.
    rc.room("open", { t: "c", name: "open" });
    rc.post(message("m1", "open", 1, "hello"));
    const { read, inTurn } = reader(rc, ["open"]);
    const ask = async () => await (await inTurn("open", () => read("rooms", request("open")))).json() as Record<string, unknown>;
    for (const info of ["7.10.0", "9.3.0", "not-a-version", "", 500]) {
      rc.control.info = info;
      expect(await ask()).toEqual({ refused: true, reason: "metadata_unknown", publicRoomName: "open" });
    }
    expect(rc.calls.filter((path) => path.endsWith(".history") || path === "subscriptions.get")).toEqual([]);
    rc.control.info = "9.2.0-rc.1";
    expect(await ask()).toMatchObject({ messages: [expect.objectContaining({ id: "m1" })] });
    // An override list replaces the built-in one.
    const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: rc.fetch });
    const direct = (extra: Partial<Parameters<typeof readRoom>[0]>) => readRoom({ transport, botId, agent: agent(["open"]), webHost: undefined, ...extra }, request("open"));
    const open = agent([]);
    open.roomScope.onlyListedRooms = false;
    expect(await direct({ agent: open, roomCeiling: () => ["elsewhere"] })).toEqual({ refused: true, reason: "not_listed" });
    expect(await direct({ agent: open, roomCeiling: () => ["open"] })).toMatchObject({ messages: [expect.objectContaining({ id: "m1" })] });
    expect(await direct({ verifiedVersions: ["9.3"] })).toEqual({ refused: true, reason: "metadata_unknown", publicRoomName: "open" });
    rc.control.hang.add("/api/info");
    expect(await direct({ deadlineMs: 50 })).toEqual({ refused: true, reason: "timeout" });
  });

  it("bounds every room call by one deadline: a hung history page ends as partial coverage at the time limit", async () => {
    const rc = workspace();
    rc.room("open", { t: "c", name: "open" });
    rc.post(message("m1", "open", 1, "hello"));
    rc.control.hang.add("channels.history");
    const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: rc.fetch });
    const begun = performance.now();
    const answer = await readRoom({ transport, botId, agent: agent(["open"]), webHost: undefined, deadlineMs: 50 }, request("open"));
    expect(answer).toMatchObject({ messages: [], coverage: { scanned: 0, stopReason: "time" } });
    // Far below the transport's own 20 s wait: the room deadline cut the request.
    expect(performance.now() - begun).toBeLessThan(5_000);
    // A stop of the answer itself is not the deadline: it ends the read as the answer's stop, not as a timeout.
    rc.control.hang.add("rooms.info");
    const stop = new AbortController();
    const stopped = readRoom({ transport, botId, agent: agent(["open"]), webHost: undefined, signal: stop.signal }, request("open"));
    stop.abort();
    await expect(stopped).rejects.toThrow();
  });

  it("throws the answer's stop while version, membership, the asked message or history is pending, never a refusal or partial result", async () => {
    for (const pending of ["/api/info", "subscriptions.get", "chat.getMessage", "channels.history"]) {
      const asked = request("open", pending === "chat.getMessage" ? { aroundMessageId: "m1" } : {});
      for (const through of ["readRoom", "tokenScopedRead"]) {
        const rc = workspace();
        rc.room("open", { t: "c", name: "open" });
        rc.post(message("m1", "open", 1, "hello"));
        rc.control.hang.add(pending);
        const stop = new AbortController();
        const transport = restTransport({ baseUrl: "http://rc.invalid", fetch: rc.fetch });
        const { read, inTurn } = reader(rc, ["open"]);
        const answer = through === "readRoom"
          ? readRoom({ transport, botId, agent: agent(["open"]), webHost: undefined, signal: stop.signal }, asked)
          : inTurn("open", () => read("rooms", asked), stop.signal);
        await vi.waitFor(() => { expect(rc.calls).toContain(pending); });
        stop.abort(new Error("answer-stopped"));
        await expect(answer, `${through} at ${pending}`).rejects.toThrow("answer-stopped");
      }
    }
  });

  it("stops both modes at the 365-day floor, lets since only narrow it, and scans at most 2,000 messages a call", async () => {
    const rc = workspace();
    rc.room("open", { t: "c", name: "open" });
    rc.post({ ...message("old", "open", 0, "error from long ago"), ts: daysAgo(400) });
    const recent = daysAgo(1);
    rc.post({ ...message("new", "open", 0, "error today"), ts: recent });
    const { read, inTurn } = reader(rc, ["open"]);
    const run = async (body: RoomCallbackRequest) => await (await inTurn("open", () => read("rooms", body))).json() as { messages: Record<string, unknown>[]; coverage: Record<string, unknown> };
    const newest = await run(request("open"));
    expect(newest.messages.map((one) => one["id"])).toEqual(["new"]);
    expect(newest.coverage).toMatchObject({ scanned: 1, oldestAt: recent, since: null, stopReason: "floor" });
    const since = daysAgo(1000);
    const found = await run({ roomId: "open", mode: "search", sourceRoom: "open", terms: ["error"], limit: 20, maxMessages: 5000, since });
    expect(found.messages.map((one) => one["id"])).toEqual(["new"]);
    expect(found.coverage).toMatchObject({ scanned: 1, since, stopReason: "floor" });

    const busy = workspace();
    busy.room("open", { t: "c", name: "open" });
    for (let i = 1; i <= 2150; i += 1) busy.post(message(`m${String(i)}`, "open", i, "note"));
    const many = reader(busy, ["open"]);
    const capped = await (await many.inTurn("open", () => many.read("rooms", request("open", { mode: "search", terms: ["absent"], maxMessages: 5000 })))).json() as { coverage: Record<string, unknown> };
    expect(capped.coverage).toMatchObject({ scanned: 2000, returned: 0, stopReason: "count" });
  });

  it("reads the newest messages or those around one, and searches literal terms, with permalinks and coverage", async () => {
    const rc = workspace();
    rc.room("open", { t: "c", name: "open" });
    rc.room("other", { t: "c", name: "other" });
    for (let i = 1; i <= 150; i += 1) rc.post(message(`m${String(i)}`, "open", i, i % 50 === 0 ? `Error in Billing ${String(i)}` : `note ${String(i)}`));
    rc.post(message("sys", "open", 151, "joined", { t: "uj" }));
    rc.post(message("s1", "other", 1, "elsewhere"));
    const { read, inTurn } = reader(rc, ["open", "other"]);
    const run = async (roomId: string, body: RoomCallbackRequest) => await (await inTurn(roomId, () => read("rooms", body))).json() as { room: unknown; messages: Record<string, unknown>[]; coverage: Record<string, unknown> };

    const newest = await run("asked-here", request("#open", { limit: 3 }));
    expect(newest.messages.map((one) => one["id"])).toEqual(["m150", "m149", "m148"]);
    expect(newest.messages[0]).toMatchObject({ permalink: "https://chat.example.test/channel/open?msg=m150", author: "asker.one", isBot: false });
    expect(newest.coverage).toMatchObject({ scanned: 4, returned: 3, stopReason: "count" });

    const around = await run("asked-here", request("open", { limit: 5, aroundMessageId: "m100" }));
    expect(around.messages.map((one) => one["id"])).toEqual(["m102", "m101", "m100", "m99", "m98"]);
    expect(await (await inTurn("asked-here", () => read("rooms", request("open", { aroundMessageId: "s1" })))).json()).toMatchObject({ refused: true, reason: "message_outside_room" });

    const found = await run("asked-here", { roomId: "asked-here", mode: "search", sourceRoom: "open", terms: ["error", "BILLING"], limit: 20, maxMessages: 5000, since: at(60) });
    expect(found.messages.map((one) => one["id"])).toEqual(["m150", "m100"]);
    expect(found.coverage).toMatchObject({ scanned: 92, returned: 2, since: at(60), stopReason: "floor" });
    // A pattern is a literal: "." matches only a dot.
    expect((await run("asked-here", { roomId: "asked-here", mode: "search", sourceRoom: "open", terms: ["."], limit: 20, maxMessages: 120 })).coverage).toMatchObject({ scanned: 120, returned: 0, stopReason: "count" });

    expect(newest.room).toEqual({ id: "open", name: "open", type: "c" });
  });
});

describe("room reads of the room the question was asked in", () => {
  interface RoomTool { execute: (input: Record<string, unknown>, ctx: { requestContext: ReturnType<typeof askedBy> }) => Promise<Record<string, unknown>> }
  // The real room tools over the token's scoped reader: the model names no room, so the tool takes the asking room's id
  // from the run's Conversation and the room fence decides it, as for a named room.
  const askHere = async (rc: ReturnType<typeof workspace>, listed: string[], here: string, tool: "rocketchat_room_read" | "rocketchat_room_search", input: Record<string, unknown>) => {
    const { read, inTurn } = reader(rc, listed);
    const tools = rocketChatTools({ appUrl: "http://app.invalid", secret: "synthetic", fetch: () => Promise.reject(new Error("no app call with a token")), scopedRead: read }, { files: false, thread: false });
    const ledger = memoryLedger();
    const result = await inTurn(here, () => inToolCall(() => (tools[tool] as unknown as RoomTool).execute(input, { requestContext: askedBy({ roomId: here }) }), ledger, tool));
    return { result, ledger };
  };

  it("reads and searches a listed public channel it was asked in, with workspace permalinks", async () => {
    const rc = workspace();
    rc.room("chan-here", { t: "c", name: "here" });
    rc.post(message("h1", "chan-here", 1, "deploy started"));
    rc.post(message("h2", "chan-here", 2, "deploy failed with 502"));
    const read = await askHere(rc, ["chan-here"], "chan-here", "rocketchat_room_read", {});
    expect(read.result).toMatchObject({ room: { id: "chan-here", name: "here", type: "c" }, coverage: { scanned: 2, returned: 2, stopReason: "end_of_history" } });
    const readMessages = read.result["messages"] as Record<string, unknown>[];
    expect(readMessages.map((one) => one["permalink"])).toEqual(["https://chat.example.test/channel/here?msg=h2", "https://chat.example.test/channel/here?msg=h1"]);
    expect(read.ledger.rows).toContainEqual(expect.objectContaining({ system: "rocketchat", recordType: "room", recordId: "chan-here" }));
    const found = await askHere(rc, ["chan-here"], "chan-here", "rocketchat_room_search", { terms: ["502"] });
    expect((found.result["messages"] as Record<string, unknown>[]).map((one) => [one["id"], one["permalink"]])).toEqual([["h2", "https://chat.example.test/channel/here?msg=h2"]]);
  });

  it("refuses a private group, a DM, an unlisted room, a colliding name and every fenced room it was asked in, before any history", async () => {
    const rc = workspace();
    rc.room("grp-here", { t: "p", name: "hidden-group-name" });
    rc.room("dm-here", { t: "d" });
    rc.room("unlisted-here", { t: "c", name: "unlisted-name" });
    rc.room("coll-here", { t: "c", name: "coll-name" });
    rc.room("decoy", { t: "c", name: "coll-here" });
    rc.room("team-here", { t: "c", name: "team-name", teamId: "team-1" });
    rc.room("abac-here", { t: "c", name: "abac-name", abacAttributes: [{ key: "level", values: ["secret"] }] });
    rc.room("away-here", { t: "c", name: "away-name" }, false);
    const listed = ["grp-here", "coll-here", "decoy", "team-here", "abac-here", "away-here"];
    // A DM is never listed in practice, so it answers as unlisted; a listed one would still be refused by its type.
    const cases: [string, string[], string][] = [
      ["grp-here", listed, "not_listed"], ["dm-here", listed, "not_listed"], ["dm-here", ["dm-here"], "type_refused"], ["unlisted-here", listed, "not_listed"],
      ["coll-here", listed, "not_listed"], ["team-here", listed, "team_refused"], ["abac-here", listed, "abac_refused"], ["away-here", listed, "bot_not_member"],
    ];
    for (const [here, rooms, reason] of cases) {
      for (const [tool, input] of [["rocketchat_room_read", {}], ["rocketchat_room_search", { terms: ["deploy"] }]] as const) {
        const { result, ledger } = await askHere(rc, rooms, here, tool, input);
        expect(result, `${tool} in ${here}`).toMatchObject({ refused: true, reason });
        expect(result).not.toHaveProperty("messages");
        expect(ledger.rows.filter((row) => row.recordType === "room" || row.recordType === "message")).toEqual([]);
      }
    }
    // A private group's name never reaches a refusal, whether it is listed or not.
    for (const rooms of [listed, []]) {
      const { result } = await askHere(rc, rooms, "grp-here", "rocketchat_room_read", {});
      expect(JSON.stringify(result)).not.toContain("hidden-group-name");
      expect(result).toMatchObject({ refused: true, reason: "not_listed" });
    }
    expect(rc.calls.filter((path) => path.endsWith(".history"))).toEqual([]);
  });
});
