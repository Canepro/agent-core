import type * as ChildProcesses from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config.ts";
import { releaseConnectionResult, type ReleaseChecks } from "../connections/tool.ts";
import { definitionDigest, type Definition } from "../connections/listing.ts";
import { docx, pdf, pdfBomb, zip } from "../test/documents.ts";
import { askedBy, testAccess } from "../test/ledger.ts";
import { tokenScopedRead } from "../token-agent/scoped-read.ts";
import type { TokenAgent } from "../token-agent/model.ts";
import type { RcMessage, RocketChatTransport } from "../token-agent/transport.ts";
import type { ToolName } from "./catalogue.ts";
import { fileBudgetKey, maxTextFileBytes, newFileBudget, textWindow, unpackCaps } from "./files.ts";
import type * as HeavySlot from "./heavy-slot.ts";
import { giveSlot, takeSlot } from "./heavy-slot.ts";
import { sourceCaches, teamTools } from "./index.ts";
import type * as SecretShapes from "./secret-shapes.ts";
import { redactedSecret, redactSecretShapes } from "./secret-shapes.ts";
import { withoutImages } from "./docs.ts";
import { largeSourceBytes, sourceBusy, withoutCutRun } from "./source-text.ts";
import { createWebSearchCache, createWebSearchCapStore } from "./web-search.ts";
import { modelVisible, redactedEmail, redactPrompt } from "./visible.ts";

// The pre-cut boundary (source-text.ts, ADR 0035 amendment) at each tool's
// boundary: the tools as the agent gets them (teamTools, with modelVisible's
// post-pass), over fake HTTP or a fake Rocket.Chat transport. Every secret is
// built at run time from a prefix and generated characters, so nothing here is
// a literal secret; a split secret is one a cut would have gone through.

// The heavy slot as the tests watch it: how many times a read asked for it (a read that asks and does not get it is
// queued by the time takeSlot returns), and, while `log` is set, each unpacking child forked, each time the slot is
// given up, and the start and end of each shape pass over a text over 1 MiB, in the order they happen.
const heavy = vi.hoisted(() => ({ takes: 0, waiters: [] as { at: number; resolve: () => void }[], log: undefined as string[] | undefined }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcesses>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      heavy.log?.push("fork");
      return actual.fork(...args);
    },
  };
});
vi.mock("./heavy-slot.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof HeavySlot>();
  return {
    ...actual,
    takeSlot: () => {
      const taken = actual.takeSlot();
      heavy.takes += 1;
      for (const waiter of heavy.waiters.filter((one) => one.at <= heavy.takes)) {
        heavy.waiters.splice(heavy.waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
      return taken;
    },
    giveSlot: () => { heavy.log?.push("give"); actual.giveSlot(); },
  };
});
vi.mock("./secret-shapes.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof SecretShapes>();
  return {
    ...actual,
    redactSecretShapes: (input: string) => {
      const large = input.length > 1024 * 1024;
      if (large) heavy.log?.push("large-redaction-start");
      const out = actual.redactSecretShapes(input);
      if (large) heavy.log?.push("large-redaction-end");
      return out;
    },
  };
});
/** Settles once reads have asked for the heavy slot `count` more times than they had when it was called. */
const slotAsked = (count: number) => new Promise<void>((resolve) => { heavy.waiters.push({ at: heavy.takes + count, resolve }); });

/** Characters from a fixed seed: the same synthetic secret on every run. */
function generated(seed: number, length: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"): string {
  let state = seed >>> 0;
  let out = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += alphabet.charAt(state % alphabet.length);
  }
  return out;
}
const codeHostToken = (seed: number) => `${["gh", "p_"].join("")}${generated(seed, 36)}`;
const base64Line = (seed: number) => generated(seed, 64, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const armour = (edge: "BEGIN" | "END") => ["-----", edge, " RSA PRIV", "ATE KEY-----"].join("");

/** Some 8-character piece of the secret that the text holds, or undefined when it holds none. */
function leak(text: string, secret: string): string | undefined {
  for (let at = 0; at + 8 <= secret.length; at += 1) {
    const piece = secret.slice(at, at + 8);
    if (text.includes(piece)) return piece;
  }
  return undefined;
}
const markers = (text: string) => text.split(redactedSecret).length - 1;
/** Plain filler of an exact length, of words no secret is made of. */
const filler = (length: number) => "INFO synthetic line\n".repeat(Math.ceil(length / 20)).slice(0, length);

type Execute = (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>>;

const appUrl = "http://app.invalid/api/apps/public/app-id";
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: appUrl, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
});

interface FakeFile { name: string; bytes: Uint8Array; size?: number }

/** The thread and file tools over the token route's scoped read, on a fake Rocket.Chat transport holding one thread. */
function scopedThread(files: Record<string, FakeFile>, replies: { id: string; msg: string }[] = []) {
  const message = (id: string, msg: string, extra: Partial<RcMessage> = {}): RcMessage => ({ _id: id, rid: "room1", msg, ts: 1_000 + replies.length, u: { _id: "u-1", username: "asker.one" }, mentions: [], files: [], links: {}, ...extra });
  const root = message("thread1", "files posted here", {
    files: Object.entries(files).map(([id, file]) => ({ _id: id, name: file.name, type: "text/plain", size: file.size ?? file.bytes.byteLength })),
    links: Object.fromEntries(Object.entries(files).map(([id, file]) => [id, `/file-upload/${id}/${file.name}`])),
  });
  const thread = replies.map((reply) => message(reply.id, reply.msg, { tmid: "thread1" }));
  const downloads: string[] = [];
  const transport: Partial<RocketChatTransport> = {
    withSignal: () => transport as RocketChatTransport,
    getMessage: (id: string) => Promise.resolve(id === "thread1" ? root : thread.find((one) => one._id === id)),
    threadMessages: (_thread: string, count: number, offset: number) => Promise.resolve({ messages: thread.slice(offset, offset + count), raw: Math.max(0, Math.min(count, thread.length - offset)) }),
    download: (_path: string, _max: number, fileId: string) => { downloads.push(fileId); return Promise.resolve(files[fileId]?.bytes ?? new Uint8Array()); },
  };
  const scopedRead = tokenScopedRead({ transport: transport as RocketChatTransport, botId: "bot-1", allowed: () => Promise.resolve(undefined), agent: () => { throw new Error("no room reads here"); }, onTokenRefused: () => undefined });
  const built = teamTools(["rocketchat_thread_read", "rocketchat_attachment_read"], config, () => Promise.reject(new Error("the app is not called on the token route")), { ...testAccess(), scopedRead });
  const budget = newFileBudget();
  const requestContext = askedBy({ roomId: "room1", threadId: "thread1" }, { [fileBudgetKey]: budget });
  const attachment = built["rocketchat_attachment_read"] as unknown as { execute: Execute };
  const threadTool = built["rocketchat_thread_read"] as unknown as { execute: Execute };
  return {
    read: (input: Record<string, unknown>) => attachment.execute({ messageId: "thread1", offset: 0, ...input }, { requestContext }),
    readThread: () => threadTool.execute({ limit: 50 }, { requestContext }),
    scopedRead, downloads, budget,
  };
}

/** rocketchat_room_search over the token route's scoped read, on a fake Rocket.Chat transport holding one listed public room. */
function scopedRoom(history: RcMessage[]) {
  const transport = {
    withSignal: () => transport,
    room: () => Promise.resolve({ _id: "chan1", t: "c", name: "synthetic-room" }),
    serverVersion: () => Promise.resolve("9.1.0"),
    subscriptions: () => Promise.resolve([{ rid: "chan1" }]),
    history: (_room: string, _type: string, count: number, offset: number) => Promise.resolve(history.slice(offset, offset + count)),
  } as unknown as RocketChatTransport;
  const agent = { roomScope: { mode: "channels_only", roomIds: ["chan1"] } } as unknown as TokenAgent;
  const scopedRead = tokenScopedRead({ transport, botId: "bot-1", allowed: () => Promise.resolve(undefined), agent: () => agent, onTokenRefused: () => undefined });
  const built = teamTools(["rocketchat_room_search"], config, () => Promise.reject(new Error("the app is not called on the token route")), { ...testAccess(), scopedRead });
  const search = built["rocketchat_room_search"] as unknown as { execute: Execute };
  return (terms: string[]) => search.execute({ terms, limit: 20 }, { requestContext: askedBy({ roomId: "chan1" }) });
}

/**
 * `work` while the test holds the shared heavy slot and two PDF reads wait for it, so its queue is full; then the
 * slot goes back and they all finish. Each read is in the queue once it has asked for the slot and not had it.
 */
const whileQueueFull = async (work: () => Promise<void>) => {
  const fits = await pdfBomb(16);
  const { read } = scopedThread({ a: { name: "a.pdf", bytes: fits }, b: { name: "b.pdf", bytes: fits } });
  expect(await takeSlot()).toBe(true);
  const queued = slotAsked(2);
  const documents = [read({ fileId: "a" }), read({ fileId: "b" })];
  try {
    await queued;
    await work();
  } finally {
    giveSlot();
    await Promise.all(documents);
  }
};

/** Every window of a file from offset 0, following nextOffset. */
async function allWindows(read: (input: Record<string, unknown>) => Promise<Record<string, unknown>>, input: Record<string, unknown>) {
  const pages: Record<string, unknown>[] = [];
  let offset: unknown = 0;
  while (typeof offset === "number") {
    const page = await read({ ...input, offset });
    pages.push(page);
    offset = page["nextOffset"];
  }
  return pages;
}

describe("text files are redacted whole before any window (T-g3-1 to T-g3-5)", () => {
  it("T-g3-1: a token straddling byte 12,288 never reaches either window, and the windows join to the redacted whole", async () => {
    const token = codeHostToken(11);
    // The token starts 15 bytes before the first window's end.
    const whole = `${filler(textWindow - 16)} ${token}\n${filler(5000)}`;
    const { read } = scopedThread({ f1: { name: "server.log", bytes: Buffer.from(whole) } });
    const pages = await allWindows(read, { fileId: "f1" });
    expect(pages).toHaveLength(2);
    const texts = pages.map((page) => String(page["text"]));
    for (const text of texts) expect(leak(text, token)).toBeUndefined();
    expect(markers(texts.join(""))).toBe(1);
    expect(texts.join("")).toBe(redactSecretShapes(whole).text);
    // The first window ends after the marker, never inside it, and offsets count the redacted text.
    expect(pages[0]).toMatchObject({ offset: 0, nextOffset: textWindow - 15 + redactedSecret.length, textBytes: Buffer.byteLength(redactSecretShapes(whole).text), secretsRedacted: 1 });
    expect(texts[0]?.endsWith(redactedSecret)).toBe(true);
  });

  it("T-g3-2: a private key whose header is in window 1 and footer in window 3 shows no body line in any window", async () => {
    const body = Array.from({ length: 230 }, (_, index) => base64Line(100 + index));
    const whole = `${filler(textWindow - 400)}${armour("BEGIN")}\n${body.join("\n")}\n${armour("END")}\n${filler(9000)}`;
    // In the file as uploaded, the header is in the first window and the footer two windows on.
    expect(Buffer.byteLength(whole.slice(0, whole.indexOf(armour("END"))))).toBeGreaterThan(2 * textWindow);
    const { read } = scopedThread({ f1: { name: "deploy.conf", bytes: Buffer.from(whole) } });
    const texts = (await allWindows(read, { fileId: "f1" })).map((page) => String(page["text"]));
    for (const text of texts) for (const line of body) expect(leak(text, line)).toBeUndefined();
    // One marker for the block, then its 231 line breaks.
    expect(markers(texts.join(""))).toBe(1);
    expect(texts.join("")).toBe(redactSecretShapes(whole).text);
  });

  it("T-g3-3: multi-byte text beside a token at a window edge keeps every character whole, and the windows join exactly", async () => {
    const token = codeHostToken(12);
    const unit = "😀中文ok ";
    let head = "";
    while (Buffer.byteLength(head) + Buffer.byteLength(unit) <= textWindow - 16) head += unit;
    // The token starts 15 bytes before the first window's end, with four-byte and three-byte characters after it.
    head += "a".repeat(textWindow - 16 - Buffer.byteLength(head));
    const whole = `${head} ${token}${"中😀".repeat(3000)}\n`;
    const { read } = scopedThread({ f1: { name: "cjk.txt", bytes: Buffer.from(whole) } });
    const pages = await allWindows(read, { fileId: "f1" });
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const text = String(page["text"]);
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFD/);
      expect(Buffer.byteLength(text)).toBe(Number(page["nextOffset"] ?? page["textBytes"]) - Number(page["offset"]));
      expect(leak(text, token)).toBeUndefined();
    }
    expect(pages.map((page) => String(page["text"])).join("")).toBe(redactSecretShapes(whole).text);
  });

  it("T-g3-4: the scoped read answers a text file with the whole file, and refuses a short download with no text", async () => {
    const whole = Buffer.from(`${filler(30_000)}end\n`);
    const { scopedRead, read } = scopedThread({
      f1: { name: "app.log", bytes: whole },
      short: { name: "cut.log", bytes: whole.subarray(0, 20_000), size: whole.byteLength },
    });
    const answer = await (await scopedRead("file", { roomId: "room1", threadId: "thread1", messageId: "thread1", fileId: "f1", offset: 4096, length: 100 }, 2 * maxTextFileBytes)).json() as Record<string, unknown>;
    expect(answer).toMatchObject({ offset: 0, size: whole.byteLength });
    expect(Buffer.from(String(answer["data"]), "base64").equals(whole)).toBe(true);
    const short = await scopedRead("file", { roomId: "room1", threadId: "thread1", messageId: "thread1", fileId: "short", offset: 0, length: maxTextFileBytes }, 2 * maxTextFileBytes);
    expect(short.status).toBe(502);
    expect(await short.json()).not.toHaveProperty("data");
    const refused = await read({ fileId: "short" });
    expect(refused["error"]).toBeTypeOf("string");
    expect(refused).not.toHaveProperty("text");
  });

  it("T-g3-5: a text file one byte over 10 MiB is refused before it is downloaded or decoded", async () => {
    const { read, downloads } = scopedThread({ big: { name: "huge.log", bytes: new Uint8Array(1), size: maxTextFileBytes + 1 } });
    const result = await read({ fileId: "big" });
    expect(result["error"]).toBeTypeOf("string");
    expect(result).not.toHaveProperty("text");
    expect(downloads).toEqual([]);
  });

  it("T-g3-5: a PDF page that would pass the hard ceiling is left out whole with the fixed note, never cut", async () => {
    const line = "synthetic report line ".repeat(5);
    const small = Array.from({ length: 50 }, (_, index) => `${line}${String(index)}`);
    // Enough text that the first page plus this one passes twice the document text cap.
    const huge = Array.from({ length: 40 }, () => line.repeat(Math.ceil((2.2 * unpackCaps.docText) / 40 / line.length)));
    // A page wide enough that the reader keeps every long line.
    const { read } = scopedThread({ doc: { name: "report.pdf", bytes: pdf([small, huge], [1_000_000, 792]) } });
    const result = await read({ fileId: "doc" });
    expect(result).toMatchObject({ pdf: { pages: 2, pagesRead: 1 }, leftOutNote: expect.stringContaining("left out") as unknown });
    expect(String(result["text"])).toContain("[page 1]");
    expect(String(result["text"])).not.toContain("[page 2]");
  });

  it("T-g3-5: a large text redaction arriving while the heavy slot's queue is full is refused with the fixed error", async () => {
    // The slot is held and two PDF reads wait for it; a text file over 1 MiB then finds the queue full.
    const big = Buffer.from(filler(largeSourceBytes + 4096));
    const { read } = scopedThread({ big: { name: "big.log", bytes: big } });
    await whileQueueFull(async () => {
      expect(await read({ fileId: "big" })).toEqual({ error: sourceBusy });
    });
    // With the slot free again, the same file reads.
    expect(await read({ fileId: "big" })).toMatchObject({ offset: 0, textBytes: big.byteLength });
  });
});

describe("documents, archives and thread messages (T-g3-6, T-g3-7)", () => {
  it("T-g3-6: an archive entry's token across a window edge, and a document's token across the text cap, never leak", async () => {
    const token = codeHostToken(21);
    const entryText = `${filler(textWindow - 16)} ${token}\n${filler(3000)}`;
    const bundle = zip([{ name: "config.yaml", data: entryText }, { name: "notes.txt", data: "synthetic notes\n" }]);
    // The Word file's text crosses the 2 MiB cap inside the token, in one paragraph the worker keeps whole.
    const docToken = codeHostToken(22);
    const word = docx([`${"x".repeat(unpackCaps.docText - 16)} ${docToken} and more of the paragraph`, "a later paragraph"]);
    const { read } = scopedThread({ bundle: { name: "logs.zip", bytes: bundle }, word: { name: "notes.docx", bytes: word } });
    const entry = await allWindows(read, { fileId: "bundle", entry: 1 });
    const entryTexts = entry.map((page) => String(page["text"]));
    for (const text of entryTexts) expect(leak(text, token)).toBeUndefined();
    expect(entryTexts.join("")).toBe(redactSecretShapes(entryText).text);
    const tail = await read({ fileId: "word", offset: unpackCaps.docText - 1000 });
    expect(leak(String(tail["text"]), docToken)).toBeUndefined();
    expect(String(tail["text"]).endsWith(redactedSecret)).toBe(true);
    expect(tail).toMatchObject({ textNote: expect.stringContaining("cut at 2 MB") as unknown });
  });

  it("T-g3-7: a 4,100-character thread message with a token straddling character 4,000 is redacted before its cut", async () => {
    const token = codeHostToken(31);
    const msg = `${"y".repeat(3984)} ${token} ${"z".repeat(4100 - 3986 - token.length)}`;
    const { readThread } = scopedThread({}, [{ id: "m1", msg }]);
    const result = await readThread();
    const text = String((result["messages"] as { text: string }[]).find((_, index) => index === 1)?.text);
    expect(leak(JSON.stringify(result), token)).toBeUndefined();
    expect(text).toBe(`${"y".repeat(3984)} ${redactedSecret} [cut at 4000 characters]`);
    expect(result["secretsRedacted"]).toBe(1);
  });

  it("drops a partial run at an edge another system cut (withoutCutRun), after redaction", () => {
    const piece = codeHostToken(32).slice(0, 15);
    expect(withoutCutRun(`kept words ${piece}`, "end")).toBe("kept words ");
    expect(withoutCutRun(`${piece} kept words`, "start")).toBe(" kept words");
    expect(withoutCutRun(`a ${redactedSecret}`, "end")).toBe(`a ${redactedSecret}`);
  });
});

/** Answers the first route whose key starts the URL, a string as text and anything else as JSON. */
function fakeHttp(routes: Record<string, unknown>) {
  return (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const key = Object.keys(routes).filter((prefix) => url.startsWith(prefix)).sort((a, b) => b.length - a.length)[0];
    if (key === undefined) return Promise.reject(new Error(`unexpected request to ${url}`));
    const body = routes[key];
    return Promise.resolve(typeof body === "string" ? new Response(body) : Response.json(body));
  };
}

const githubConfig = { ...config, github: { repositories: ["RocketChat/Rocket.Chat"], token: "test-token" } };
async function call(name: ToolName, routes: Record<string, unknown>, input: Record<string, unknown>, settings: Parameters<typeof teamTools>[1] = githubConfig): Promise<Record<string, unknown>> {
  const tool = teamTools([name], settings, fakeHttp(routes), testAccess())[name] as unknown as { execute: Execute };
  return tool.execute(input, { requestContext: askedBy() });
}
const api = "https://api.github.com/repos/RocketChat/Rocket.Chat";

describe("GitHub (T-g3-8 to T-g3-10)", () => {
  it("T-g3-8: issue body, comment and commit subject tokens across their clips never leak", async () => {
    const bodyToken = codeHostToken(41);
    const commentToken = codeHostToken(42);
    const subjectToken = codeHostToken(43);
    const issue = await call("github_read_issue", {
      [`${api}/issues/7/timeline`]: [],
      [`${api}/issues/7/comments`]: [{ user: { login: "someone" }, body: `${"c".repeat(2989)} ${commentToken} after` }],
      [`${api}/issues/7`]: { number: 7, title: "Synthetic", state: "open", comments: 1, body: `${"b".repeat(7984)} ${bodyToken} after` },
    }, { number: 7, comments: 1 });
    for (const token of [bodyToken, commentToken]) expect(leak(JSON.stringify(issue), token)).toBeUndefined();
    expect(String(issue["body"])).toBe(`${"b".repeat(7984)} ${redactedSecret} [cut at 8000 characters]`);
    expect(issue["secretsRedacted"]).toBe(2);
    const commit = { sha: "a1", html_url: "https://github.com/RocketChat/Rocket.Chat/commit/a1", commit: { message: `${"s".repeat(189)} ${subjectToken}\n\nbody`, committer: { date: "2026-09-10T00:00:00Z" } }, author: { login: "dev" } };
    const compared = await call("github_compare", { [`${api}/compare/8.6.0...8.7.0`]: { status: "ahead", total_commits: 1, commits: [commit], files: [] } }, { base: "8.6.0", head: "8.7.0" });
    expect(leak(JSON.stringify(compared), subjectToken)).toBeUndefined();
    expect((compared["commits"] as { title: string }[])[0]?.title).toBe(`${"s".repeat(189)} ${redactedSecret} [cut at 200 characters]`);
  });

  it("T-g3-9: release pages join to the redacted notes, and a term found only inside a secret matches nothing", async () => {
    const token = codeHostToken(51);
    const notes = `${"n".repeat(7989)} ${token} ${"m".repeat(9000)}`;
    const routes = { [`${api}/releases/tags/8.9.0`]: { tag_name: "8.9.0", html_url: "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.0", body: notes } };
    const pages: Record<string, unknown>[] = [];
    for (let offset: unknown = 0; typeof offset === "number"; offset = pages.at(-1)?.["nextOffset"]) pages.push(await call("github_search_releases", routes, { tag: "8.9.0", offset }));
    const bodies = pages.map((page) => String(page["body"]));
    for (const body of bodies) expect(leak(body, token)).toBeUndefined();
    expect(bodies.join("")).toBe(redactSecretShapes(notes).text);
    expect(markers(bodies.join(""))).toBe(1);
    expect(pages[0]).toMatchObject({ nextOffset: 7990 + redactedSecret.length, totalCharacters: redactSecretShapes(notes).text.length });
    const probe = token.slice(10, 22);
    const search = await call("github_search_releases", { [`${api}/releases?per_page=100&page=1`]: [{ tag_name: "8.9.0", body: `Notes with ${token} inside` }] }, { text: probe });
    expect(search["matches"]).toEqual([]);
  });

  it("T-g3-10: a private key at lines 395 to 420 shows no body line in either 400-line window, and line numbers hold", async () => {
    const body = Array.from({ length: 24 }, (_, index) => base64Line(200 + index));
    const lines = Array.from({ length: 900 }, (_, index) => `line ${String(index + 1)} of synthetic source`);
    lines.splice(394, 26, armour("BEGIN"), ...body, armour("END"));
    // A second key at lines 561 to 760, so a window of lines 601 to 700 holds neither of its armour lines.
    const inner = Array.from({ length: 198 }, (_, index) => base64Line(300 + index));
    lines.splice(560, 200, armour("BEGIN"), ...inner, armour("END"));
    const file = lines.join("\n");
    const routes = { "https://raw.githubusercontent.com/RocketChat/Rocket.Chat/HEAD/config/key.txt": file };
    const first = await call("github_read_file", routes, { path: "config/key.txt", startLine: 1, endLine: 400 });
    const second = await call("github_read_file", routes, { path: "config/key.txt", startLine: 401, endLine: 800 });
    for (const window of [first, second]) {
      expect(window["totalLines"]).toBe(900);
      for (const line of body) expect(leak(String(window["text"]), line)).toBeUndefined();
    }
    const firstLines = String(first["text"]).split("\n");
    expect(firstLines).toHaveLength(400);
    // The block's marker on its header's line, and its other lines empty, so line numbers hold.
    expect(firstLines.slice(394)).toEqual([redactedSecret, ...Array.from({ length: 5 }, () => "")]);
    expect(firstLines[393]).toBe("line 394 of synthetic source");
    const secondLines = String(second["text"]).split("\n");
    expect(secondLines.slice(0, 20)).toEqual(Array.from({ length: 20 }, () => ""));
    expect(secondLines[20]).toBe("line 421 of synthetic source");
    const middle = await call("github_read_file", routes, { path: "config/key.txt", startLine: 601, endLine: 700 });
    for (const line of inner) expect(leak(String(middle["text"]), line)).toBeUndefined();
    expect(secondLines[160]).toBe(redactedSecret);
    expect(String(middle["text"]).split("\n")).toEqual(Array.from({ length: 100 }, () => ""));
  });
});

describe("Jira, docs, web search and connectors (T-g3-11 to T-g3-13)", () => {
  const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

  it("T-g3-11: Jira description and comment tokens across their clips, and secret key pairs, never leak", async () => {
    const site = "https://synthetic.atlassian.net";
    const jira = loadConfig({
      AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
      AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value", AGENT_CORE_JIRA_URL: site, AGENT_CORE_JIRA_EMAIL: "svc-reader@agents.invalid", AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value",
    });
    const descriptionToken = codeHostToken(61);
    const commentToken = codeHostToken(62);
    const jsonPassword = generated(63, 20);
    const envPassword = generated(64, 20);
    const pairs = `${["\"pass", "word\": \"", jsonPassword, "\""].join("")}\n${["DB_PASS", "WORD="].join("")}${envPassword}\n`;
    const padded = `${pairs}${"d".repeat(7984 - pairs.length)} ${descriptionToken} after`;
    const issue = await call("jira_read_issue", {
      [`${site}/rest/api/3/issue/SUP-1/comment`]: { total: 1, comments: [{ author: { displayName: "Agent" }, created: "2026-11-01T00:00:00Z", body: adf(`${"c".repeat(2989)} ${commentToken} after`) }] },
      [`${site}/rest/api/3/issue/SUP-1`]: { key: "SUP-1", fields: { summary: "Synthetic", description: adf(padded), created: "2026-11-01T00:00:00Z" } },
    }, { key: "SUP-1", comments: 1 }, jira);
    const shown = JSON.stringify(issue);
    for (const secret of [descriptionToken, commentToken, jsonPassword, envPassword]) expect(leak(shown, secret)).toBeUndefined();
    expect(String(issue["description"])).toContain(`${["DB_PASS", "WORD="].join("")}${redactedSecret}`);
    expect(issue["secretsRedacted"]).toBe(4);
  });

  it("T-g3-12: a docs page and a web search description with a token across their clips never leak", async () => {
    const pageToken = codeHostToken(71);
    const page = `# Synthetic page\n${"p".repeat(1000 - 17 - 16)} ${pageToken} after`;
    const docs = await call("docs_read", { "https://docs.rocket.chat/docs/synthetic.md": page }, { url: "https://docs.rocket.chat/docs/synthetic", maxCharacters: 1000 });
    expect(leak(JSON.stringify(docs), pageToken)).toBeUndefined();
    expect(String(docs["text"])).toContain(redactedSecret);

    const snippetToken = codeHostToken(72);
    const dir = mkdtempSync(join(tmpdir(), "pre-cut-web-"));
    try {
      const capFile = join(dir, "web-search-cap.json");
      const web = loadConfig({
        AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
        AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value", AGENT_CORE_WEB_PROVIDER: "searxng", AGENT_CORE_WEB_ENDPOINT: "http://127.0.0.1:9",
        AGENT_CORE_WEB_DATA_POLICY: "operator-local", AGENT_CORE_WEB_CAP_FILE: capFile, AGENT_CORE_WEB_CACHE_TTL_SECONDS: "0",
      });
      const fetchImpl = fakeHttp({ "http://127.0.0.1:9/search": { results: [{ title: "Result", url: "https://result.example.org/a", content: `${"w".repeat(489)} ${snippetToken} after` }] } });
      const built = teamTools(["web_search"], web, fetchImpl, testAccess(), sourceCaches(fetchImpl, undefined, createWebSearchCache(), createWebSearchCapStore(capFile)), { agentId: "synthetic-agent" });
      const searched = await (built["web_search"] as unknown as { execute: Execute }).execute({ query: "synthetic question" }, { requestContext: askedBy() });
      expect(leak(JSON.stringify(searched), snippetToken)).toBeUndefined();
      expect(JSON.stringify(searched)).toContain(redactedSecret);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("T-g3-13: a connector's text and structured results lose their secrets, their keys stay", async () => {
    const tool: Definition = { name: "query", description: "Synthetic", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: { password: { type: "string" }, rows: { type: "integer" } } } };
    const ref = { incarnation: "first", name: tool.name, digest: definitionDigest(tool), modelDescription: "Query synthetic logs", arguments: {}, result: { mode: "text" as const } };
    const checks: ReleaseChecks = { current() { /* Inert grant. */ }, scanDecoded() { /* No registered values here. */ }, writeRead: () => Promise.resolve() };
    const grafana = `${["gl", "sa_"].join("")}${generated(81, 32)}_${generated(82, 8, "0123456789abcdef")}`;
    const dbPassword = generated(83, 18);
    const jsonPassword = generated(84, 18);
    const text = `token ${grafana}\nurl ${["postgres://app:", dbPassword, "@db.internal:5432/main"].join("")}\n${["{\"pass", "word\": \"", jsonPassword, "\"}"].join("")}`;
    const released = await releaseConnectionResult({ destination: "logs" }, ref, "first", tool, { content: [{ type: "text", text }] }, checks);
    const shown = JSON.stringify(released.visible);
    for (const secret of [grafana, dbPassword, jsonPassword]) expect(leak(shown, secret)).toBeUndefined();
    expect(String(released.visible["content"])).toContain(`postgres://${redactedSecret}@db.internal:5432/main`);
    expect(released.visible["secretsRedacted"]).toBe(3);
    const structuredPassword = generated(85, 10);
    const fields = await releaseConnectionResult({ destination: "logs" }, { ...ref, result: { mode: "fields" as const, paths: ["password", "rows"] } }, "first", tool, { structuredContent: { password: structuredPassword, rows: 3 } }, checks);
    expect(fields.visible["content"]).toEqual({ password: redactedSecret, rows: 3 });
    expect(fields.visible["secretsRedacted"]).toBe(1);
  });
});

describe("the post-pass and the prompt pass (I-g3-7, I-g3-10)", () => {
  it("modelVisible redacts every result with no opt-out, adds to the tool's own count, and replaces a secret key's value whole", () => {
    const token = codeHostToken(91);
    const visible = modelVisible({ secretsRedacted: 2, note: `left ${token}`, config: { client_secret: generated(92, 6), apiKey: "${API_KEY}", max_tokens: "4096" } });
    expect(leak(JSON.stringify(visible), token)).toBeUndefined();
    expect(visible).toMatchObject({ secretsRedacted: 4, config: { client_secret: redactedSecret, apiKey: "${API_KEY}", max_tokens: "4096" } });
  });

  it("redactPrompt redacts secret shapes in every message but the person's own", () => {
    const token = codeHostToken(93);
    const prompt = [
      { role: "system", content: "Synthetic instructions." },
      { role: "user", content: [{ type: "text", text: `my own ${token}` }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "old_tool", output: { type: "json", value: { text: `stored ${token}` } } }] },
    ];
    const out = (redactPrompt.processLLMRequest({ prompt } as never) as unknown as { prompt: unknown[] }).prompt;
    expect(JSON.stringify(out[1])).toContain(token);
    expect(leak(JSON.stringify(out[2]), token)).toBeUndefined();
  });
});

describe("markers, long and quoted credentials, docs search, large fields and the final cut (T-g3-16 to T-g3-24)", () => {
  const lower = (seed: number, length: number) => generated(seed, length, "abcdefghijkmnopqrstuvwxyz");
  const key = ["pass", "word"].join("");
  const checks: ReleaseChecks = { current() { /* Inert grant. */ }, scanDecoded() { /* No registered values here. */ }, writeRead: () => Promise.resolve() };

  it("T-g3-16: a marker with text beside it exempts nothing, in a connector field and in file text", async () => {
    const tail = lower(201, 24);
    const head = lower(202, 24);
    const tool: Definition = { name: "query", description: "Synthetic", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: { [key]: { type: "string" }, rows: { type: "integer" } } } };
    const ref = { incarnation: "first", name: tool.name, digest: definitionDigest(tool), modelDescription: "Query synthetic logs", arguments: {}, result: { mode: "fields" as const, paths: [key, "rows"] } };
    const fields = await releaseConnectionResult({ destination: "logs" }, ref, "first", tool, { structuredContent: { [key]: `${redactedSecret}${tail}`, rows: 3 } }, checks);
    expect(fields.visible["content"]).toEqual({ [key]: redactedSecret, rows: 3 });
    expect(leak(JSON.stringify(fields.visible), tail)).toBeUndefined();
    const text = `{"${key}": "${redactedSecret}${tail}", "user": "kept-name"}\n${key}=${head}${redactedSecret}\n`;
    const { read } = scopedThread({ f1: { name: "config.json", bytes: Buffer.from(text) } });
    const page = await read({ fileId: "f1" });
    for (const secret of [tail, head]) expect(leak(String(page["text"]), secret)).toBeUndefined();
    expect(String(page["text"])).toBe(`{"${key}": "${redactedSecret}", "user": "kept-name"}\n${key}=${redactedSecret}\n`);
  });

  it("T-g3-17: credentials past each pattern's bound leave no tail in a file read or in a model request", async () => {
    const secrets = [lower(211, 6000), lower(212, 5000), lower(213, 4500), lower(214, 300), lower(215, 4200)];
    const text = [
      `Authorization: Bearer ${secrets[0] ?? ""}`, `${key}=${secrets[1] ?? ""}`, `get https://h.invalid/x?token=${secrets[2] ?? ""}&page=2`,
      `cache redis://app:${secrets[3] ?? ""}@localhost:6379/0`, `{"${key}": "${secrets[4] ?? ""}", "kept": 1}`, "end",
    ].join("\n");
    const { read } = scopedThread({ f1: { name: "long.log", bytes: Buffer.from(text) } });
    const pages = await allWindows(read, { fileId: "f1" });
    const joined = pages.map((page) => String(page["text"])).join("");
    for (const secret of secrets) expect(leak(joined, secret)).toBeUndefined();
    expect(joined).toContain("&page=2");
    expect(joined).toContain(`redis://${redactedSecret}@localhost:6379/0`);
    const prompt = [{ role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "old_tool", output: { type: "json", value: { text } } }] }];
    const out = (redactPrompt.processLLMRequest({ prompt } as never) as unknown as { prompt: unknown[] }).prompt;
    for (const secret of secrets) expect(leak(JSON.stringify(out), secret)).toBeUndefined();
  });

  it("T-g3-18: escaped quotes in a quoted secret leave no suffix at the HTTP boundary, and the next field stays", async () => {
    const first = lower(221, 12);
    const second = lower(222, 18);
    const lines = ["\\\"", "\\\\", "\\\\\\\""].map((escape) => `{"${key}": "${first}${escape}${second}", "user": "kept-name"}`);
    const docs = await call("docs_read", { "https://docs.rocket.chat/docs/config.md": `# Config\n${lines.join("\n")}\n` }, { url: "https://docs.rocket.chat/docs/config" });
    const shown = String(docs["text"]);
    for (const secret of [first, second]) expect(leak(shown, secret)).toBeUndefined();
    expect(shown.split("\n").slice(1, 4)).toEqual(Array.from({ length: 3 }, () => `{"${key}": "${redactedSecret}", "user": "kept-name"}`));
  });

  it("T-g3-19: docs_search ranks redacted index fields, so a word found only inside a secret selects nothing", async () => {
    const word = lower(231, 14);
    const index = [
      "# Synthetic docs",
      "- [Install guide](https://docs.rocket.chat/docs/install.md): How to install the server.",
      `- [Config page](https://docs.rocket.chat/docs/config.md): Set ${key}=${word} before start.`,
    ].join("\n");
    const routes = { "https://docs.rocket.chat/llms.txt": index };
    expect(await call("docs_search", routes, { query: word, sources: ["docs"] })).toEqual({ docs: [] });
    const found = await call("docs_search", routes, { query: "config page", sources: ["docs"] });
    expect(found["docs"]).toEqual([{ title: "Config page", url: "https://docs.rocket.chat/docs/config", description: `Set ${key}=${redactedSecret} before start.` }]);
  });

  it("T-g3-20: a GitHub body and a Jira description over 1 MiB arriving while the heavy slot's queue is full are refused", async () => {
    const site = "https://synthetic.atlassian.net";
    const jira = loadConfig({
      AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
      AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value", AGENT_CORE_JIRA_URL: site, AGENT_CORE_JIRA_EMAIL: "svc-reader@agents.invalid", AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value",
    });
    const large = filler(largeSourceBytes + 4096);
    const githubRoutes = { [`${api}/issues/7/timeline`]: [], [`${api}/issues/7`]: { number: 7, title: "Synthetic", state: "open", comments: 0, body: large } };
    const jiraRoutes = { [`${site}/rest/api/3/issue/SUP-1`]: { key: "SUP-1", fields: { summary: "Synthetic", description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: large }] }] } } } };
    await whileQueueFull(async () => {
      expect(await call("github_read_issue", githubRoutes, { number: 7, comments: 0 })).toEqual({ error: sourceBusy });
      expect(await call("jira_read_issue", jiraRoutes, { key: "SUP-1", comments: 0 }, jira)).toEqual({ error: sourceBusy });
    });
    // With the slot free again, both read, each body clipped after its whole redaction.
    expect(await call("github_read_issue", githubRoutes, { number: 7, comments: 0 })).toMatchObject({ number: 7, body: expect.stringContaining("[cut at 8000 characters]") as unknown });
    expect(await call("jira_read_issue", jiraRoutes, { key: "SUP-1", comments: 0 }, jira)).toMatchObject({ description: expect.stringContaining("[cut at 8000 characters]") as unknown });
  });

  it("T-g3-21: modelVisible's final size cut never splits a secret or email marker, beside multi-byte text too, and stays under its byte cap", () => {
    const cases = [
      { text: `${"a".repeat(300)}${redactedSecret}${"b".repeat(700)}`, plain: /^a*b*$/u, before: "a".repeat(300) },
      { text: `${"a".repeat(300)}${redactedEmail}${"b".repeat(700)}`, plain: /^a*b*$/u, before: "a".repeat(300) },
      // Adjacent markers of both kinds, and a literal email marker as redacted tool text would hold one.
      { text: `${"a".repeat(300)}${redactedSecret}${redactedEmail}${redactedEmail}${"b".repeat(300)}${redactedEmail}${"c".repeat(300)}`, plain: /^a*b*c*$/u, before: "a".repeat(300) },
      // Two-byte letters, then four-byte emoji (surrogate pairs), on each side of the markers; the first marker sits past
      // the 200 characters below which nothing is cut.
      { text: `${"é".repeat(250)}${redactedEmail}${"😀".repeat(100)}${redactedSecret}${"ü".repeat(300)}`, plain: /^é*(?:😀)*ü*$/u, before: "é".repeat(250) },
    ];
    for (const { text, plain, before } of cases) {
      let movedBack = 0;
      let fitted = 0;
      for (let maxBytes = 200; maxBytes <= Buffer.byteLength(text) + 100; maxBytes += 1) {
        const visible = modelVisible({ text }, { maxBytes });
        if (typeof visible["text"] !== "string") continue;
        fitted += 1;
        const label = `${text.slice(0, 3)} at ${String(maxBytes)} bytes`;
        expect(Buffer.byteLength(JSON.stringify(visible)), label).toBeLessThanOrEqual(maxBytes);
        const shown = visible["text"].replace(/ \[cut\]$/, "");
        // With whole markers taken out only the plain text is left: a piece of a marker, or half of a surrogate pair, fails.
        expect(shown.split(redactedSecret).join("").split(redactedEmail).join(""), label).toMatch(plain);
        if (shown === before) movedBack += 1;
      }
      expect(fitted, text.slice(0, 3)).toBeGreaterThan(100);
      // Several caps pick a length inside the first marker; each keeps the text before it.
      expect(movedBack, text.slice(0, 3)).toBeGreaterThan(1);
    }
  });

  it("T-g3-22: docs_read drops images in one pass: a page of '![' with no ']' reads in linear time, and images still go", async () => {
    const flood = "![".repeat(1_900_000);
    const started = performance.now();
    const docs = await call("docs_read", { "https://docs.rocket.chat/docs/flood.md": flood }, { url: "https://docs.rocket.chat/docs/flood", maxCharacters: 1000 });
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(String(docs["text"]).startsWith("![![")).toBe(true);
    // The same result as the pattern it replaces, on short texts of its own characters.
    const pattern = /!\[[^\]]*\]\([^)]*\)/g;
    for (let seed = 1; seed <= 3000; seed += 1) {
      const sample = generated(seed, 1 + (seed % 40), "![]()a\n");
      expect(withoutImages(sample), JSON.stringify(sample)).toBe(sample.replace(pattern, "[image]"));
    }
    expect(withoutImages("see ![a diagram](https://x.invalid/a.png) and ![b](c)")).toBe("see [image] and [image]");
  });

  it("T-g3-23: a room search over a message over 1 MiB is refused while the heavy slot's queue is full, though no term matches it", async () => {
    const large: RcMessage = { _id: "big1", rid: "chan1", msg: filler(largeSourceBytes + 4096), ts: Date.now() - 60_000, u: { _id: "u-1", username: "asker.one" }, mentions: [], files: [], links: {} };
    const search = scopedRoom([large]);
    await whileQueueFull(async () => {
      expect(await search(["absent-term"])).toEqual({ error: sourceBusy });
    });
    // With the slot free again, the same search reads the message and finds nothing; a matching one returns it cut,
    // its whole redaction taking the slot again after the search let it go.
    expect(await search(["absent-term"])).toMatchObject({ messages: [], coverage: { scanned: 1, returned: 0 } });
    const found = await search(["synthetic"]);
    expect(found).toMatchObject({ coverage: { scanned: 1, returned: 1 } });
    expect(String((found["messages"] as Record<string, unknown>[])[0]?.["text"])).toMatch(/ \[cut\]$/);
  });

  it("T-g3-24: docs_search redacts an index entry over 1 MiB in the heavy slot: refused while the queue is full, and done before a queued read starts", async () => {
    const description = "synthetic words ".repeat(Math.ceil((2.5 * largeSourceBytes) / 16));
    const index = `# Synthetic docs\n- [Large page](https://docs.rocket.chat/docs/large.md): ${description}\n- [Install guide](https://docs.rocket.chat/docs/install.md): How to install the server.`;
    const routes = { "https://docs.rocket.chat/llms.txt": index };
    const install = [{ title: "Install guide", url: "https://docs.rocket.chat/docs/install", description: "How to install the server." }];
    await whileQueueFull(async () => {
      expect(await call("docs_search", routes, { query: "install", sources: ["docs"] })).toEqual({ docs: { error: sourceBusy } });
    });
    // The test holds the slot, the search waits for it, and a PDF waits behind the search. The PDF's child starts
    // only once the search let the slot go, and the search lets it go only after the large field was redacted, so
    // the child never runs beside the large redaction.
    const fits = await pdfBomb(16);
    const { read } = scopedThread({ a: { name: "a.pdf", bytes: fits } });
    expect(await takeSlot()).toBe(true);
    const log: string[] = [];
    heavy.log = log;
    try {
      const searchQueued = slotAsked(1);
      const searching = call("docs_search", routes, { query: "install", sources: ["docs"] });
      await searchQueued;
      const readQueued = slotAsked(1);
      const reading = read({ fileId: "a" });
      await readQueued;
      giveSlot();
      const [found] = await Promise.all([searching, reading]);
      expect(found).toEqual({ docs: install });
    } finally {
      heavy.log = undefined;
    }
    // The test gives the slot to the search; the search redacts the large field whole and only then gives the slot
    // to the PDF read, whose child starts and, once done, gives the slot up.
    expect(log).toEqual(["give", "large-redaction-start", "large-redaction-end", "give", "fork", "give"]);
  });
});
