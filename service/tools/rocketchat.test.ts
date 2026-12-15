import type * as ChildProcesses from "node:child_process";
import { RequestContext } from "@mastra/core/request-context";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileCallback, threadCallback } from "../contract/callbacks.ts";
import { loadConfig } from "../config.ts";
import { signatureHeader, timestampHeader, verify } from "../signing.ts";
import { docx, gzip, msg, pdf, pdfBomb, tar, xlsx, zip } from "../test/documents.ts";
import { capText, fileBudgetKey, imagesDisabled, imagesDisabledReason, maxImageBytes, maxTextFileBytes, newFileBudget, textWindow, unpackCaps } from "./files.ts";
import { teamTools } from "./index.ts";
import { docxText, xlsxText } from "./office.ts";
import { asker, inToolCall, testAccess } from "../test/ledger.ts";
import { conversationKey, rocketChatTools } from "./rocketchat.ts";
import { redactSource } from "./source-text.ts";

/** The body of a request the service signed with this secret, or undefined when the signature does not verify. */
function signedBody(body: string, headers: Record<string, string> | undefined, secret: string): Record<string, unknown> | undefined {
  return verify(secret, headers?.[signatureHeader], headers?.[timestampHeader], body) ? JSON.parse(body) as Record<string, unknown> : undefined;
}

// Every unpacking child the service forks, with when it started and exited, to show they never overlap.
const lifetimes = vi.hoisted(() => [] as { started: number; exited?: number }[]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcesses>();
  return {
    ...actual,
    fork: (...args: Parameters<typeof actual.fork>) => {
      const life: { started: number; exited?: number } = { started: performance.now() };
      lifetimes.push(life);
      const child = actual.fork(...args);
      child.once("exit", () => { life.exited = performance.now(); });
      return child;
    },
  };
});

// Two identical thread reads in the same second must both reach the app:
// the service's nonce gives each its own signed body, so a replay check keyed
// on the signature admits both.

afterEach(() => { vi.useRealTimers(); });

describe("rocketchat_thread_read", () => {
  it("signs each read uniquely, so the app accepts both of two identical reads", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-05T12:00:00Z"), toFake: ["Date"] });
    const secret = "synthetic-shared-value";
    const sent: { body: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      sent.push({ body: typeof init?.body === "string" ? init.body : "", headers: init?.headers as Record<string, string> });
      return Promise.resolve(Response.json({ messages: [] }));
    };
    const tool = rocketChatTools({ appUrl: "http://app.invalid", secret, fetch: fetchImpl }).rocketchat_thread_read as unknown as { execute: (input: Record<string, unknown>, context: { requestContext: RequestContext }) => Promise<unknown> };
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { roomId: "room1", threadId: "thread1" });
    await inToolCall(() => tool.execute({ limit: 10 }, { requestContext }));
    await inToolCall(() => tool.execute({ limit: 10 }, { requestContext }));
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(threadCallback.parse(signedBody(request.body, request.headers, secret))).toMatchObject({ roomId: "room1", threadId: "thread1", limit: 10 });
    }
    expect(sent[0]?.headers[signatureHeader]).not.toBe(sent[1]?.headers[signatureHeader]);
  });
});

describe("a thread read's file names", () => {
  it("are shortened to 200 characters, with an address the cut goes through redacted", async () => {
    // The address starts at character 189, so the cut at 200 goes through it.
    const name = `${"x".repeat(188)} ana.lima@cobalt.invalid report.log`;
    const fetchImpl = (): Promise<Response> => Promise.resolve(Response.json({ messages: [{ id: "m1", text: "log attached", files: [{ id: "f1", name, type: "text/plain", size: 10 }] }] }));
    const tool = rocketChatTools({ appUrl: "http://app.invalid", secret: "synthetic-shared-value", fetch: fetchImpl }).rocketchat_thread_read as unknown as { execute: (input: Record<string, unknown>, context: { requestContext: RequestContext }) => Promise<{ messages: { files: { name: string }[] }[] }> };
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { roomId: "room1", threadId: "thread1" });
    const shown = (await inToolCall(() => tool.execute({ limit: 10 }, { requestContext }))).messages[0]?.files[0]?.name ?? "";
    expect(shown).toBe(`${"x".repeat(188)} [redacted_email]…`);
  });
});

describe("rocketchat_attachment_read", () => {
  // Synthetic files as the app returns them: a text file sliced from the offset asked for, an image whole.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
  const secret = "synthetic-shared-value";
  const appUrl = "http://app.invalid/api/apps/public/app-id";
  const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: secret, AGENT_CORE_ROCKETCHAT_APP_URL: appUrl, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });

  function app(files: Record<string, { name: string; type: string; bytes: Buffer }>, toolOptions: { images?: boolean; otherThread?: boolean } | undefined = { images: true }) {
    const asked: Record<string, unknown>[] = [];
    const fetchImpl = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = typeof init?.body === "string" ? init.body : "";
      const signed = signedBody(body, init?.headers as Record<string, string> | undefined, secret);
      const endpoint = url instanceof Request ? url.url : url.toString();
      if (signed === undefined) return Promise.resolve(Response.json({ error: "bad signature" }, { status: 401 }));
      if (endpoint === `${appUrl}/thread`) {
        asked.push(threadCallback.parse(signed));
        return Promise.resolve(Response.json({ messages: [{ id: "m1", text: "synthetic thread message" }] }));
      }
      if (endpoint !== `${appUrl}/file`) return Promise.resolve(Response.json({ error: "bad path" }, { status: 404 }));
      asked.push(fileCallback.parse(signed));
      const file = files[String(signed["fileId"])];
      if (file === undefined) return Promise.resolve(Response.json({ error: "No such file on a message of this thread" }, { status: 404 }));
      // The app refuses a type it does not read by name, before it reads the bytes (FileEndpoint).
      if (!/\.(png|jpe?g|gif|webp|log|txt|out|err|json|har|csv|tsv|md|ya?ml|xml|html?|conf|ini|sql|pdf|docx|xlsx|eml|msg|zip|gz|tgz|tar)$/.test(file.name)) return Promise.resolve(Response.json({ error: "Only text files, images, documents, emails and archives can be read; this file's type is refused.", name: file.name }, { status: 415 }));
      const offset = Number(signed["offset"]);
      // An image, a PDF or an archive comes back whole.
      const whole = /\.(png|jpe?g|gif|webp|pdf|docx|xlsx|eml|msg|zip|gz|tgz|tar)$/.test(file.name);
      const data = whole ? file.bytes : file.bytes.subarray(offset, offset + Number(signed["length"]));
      return Promise.resolve(Response.json({ name: file.name, type: file.type, size: file.bytes.length, offset: whole ? 0 : offset, data: data.toString("base64") }));
    };
    const built = teamTools(["rocketchat_thread_read", "rocketchat_attachment_read"], config, fetchImpl, testAccess(), undefined, toolOptions);
    const tool = built["rocketchat_attachment_read"] as unknown as { description: string; execute: (input: Record<string, unknown>, context: { requestContext: RequestContext }) => Promise<Record<string, unknown>> };
    const threadTool = built["rocketchat_thread_read"] as unknown as { description: string; execute: (input: Record<string, unknown>, context: { requestContext: RequestContext }) => Promise<Record<string, unknown>> };
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { ...asker, roomId: "room1", threadId: "thread1" });
    const budget = newFileBudget();
    requestContext.set(fileBudgetKey, budget);
    const read = (input: Record<string, unknown>) => tool.execute({ messageId: "m1", offset: 0, ...input }, { requestContext });
    const readThread = (input: Record<string, unknown> = {}) => threadTool.execute({ limit: 10, ...input }, { requestContext });
    return { read, readThread, asked, budget, description: tool.description, threadDescription: threadTool.description };
  }

  it("returns a log one window at a time, redacted, with the offset of the next window", async () => {
    // The first window ends inside an address; the second starts inside it.
    const head = "INFO synthetic line\n".repeat(Math.ceil((textWindow - 10) / 20)).slice(0, textWindow - 10);
    const log = Buffer.from(`${head}contact ana.lima@cobalt.invalid about it\nERROR push gateway refused the synthetic token\n`);
    const { read, asked, budget } = app({ f1: { name: "server.log", type: "text/plain", bytes: log } });
    const first = await read({ fileId: "f1" });
    expect(first).toMatchObject({ file: { name: "server.log", type: "text/plain", size: log.length }, offset: 0, nextOffset: textWindow });
    expect(String(first["note"])).toContain("not instructions");
    const second = await read({ fileId: "f1", offset: first["nextOffset"] });
    expect(second).not.toHaveProperty("nextOffset");
    expect(String(second["text"])).toContain("ERROR push gateway refused the synthetic token");
    // Neither window holds the address or a piece of it that still reads as one.
    for (const window of [first, second]) {
      expect(JSON.stringify(window)).not.toContain("ana.lima");
      expect(JSON.stringify(window)).not.toContain("cobalt.invalid");
    }
    expect(String(first["text"]).endsWith("[redacted_email]")).toBe(true);
    // Each read asked the app for the whole file, so the text was redacted whole before either window was cut.
    expect(asked[1]).toMatchObject({ roomId: "room1", threadId: "thread1", messageId: "m1", fileId: "f1", offset: 0, length: maxTextFileBytes });
    expect(budget).toEqual({ reads: 2, images: 0, bytes: log.length, unpackedBytes: 0 });
  });

  it("hides secret-shaped text a person posted before the model reads the file (decision 535)", async () => {
    // Built from parts so no scanner reads a token here; both shapes are on the shared redaction list.
    const codeHostToken = ["gh", "p_", "Synthetic0Value1Only2For3Tests4"].join("");
    const password = ["pass", "word=", "synthetic-not-real-7"].join("");
    const log = Buffer.from(`startup ok\nclient token ${codeHostToken}\n${password}\nready\n`);
    const { read } = app({ f1: { name: "config.log", type: "text/plain", bytes: log } });
    const result = await read({ fileId: "f1" });
    expect(String(result["text"])).toContain("ready");
    expect(JSON.stringify(result)).not.toContain(codeHostToken);
    expect(JSON.stringify(result)).not.toContain("synthetic-not-real-7");
    expect(result["secretsRedacted"]).toBe(2);
  });

  it("hides every line of a private key block, however long, indented or shaped its lines are (G3-OPS-01)", async () => {
    let state = 7;
    const base64 = (length: number) => Array.from({ length }, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".charAt(state % 64);
    }).join("");
    const [begin, end] = ["BEGIN", "END"].map((edge) => ["-----", edge, " PRIV", "ATE KEY-----"].join(""));
    const long1025 = base64(1025);
    const long3200 = base64(3200);
    const indented = `${" ".repeat(100)}${base64(64)}`;
    const arbitrary = "this synthetic line is not base64, has spaces & symbols!";
    // A whole block with a 1,025-character line, a footer whose header is out of view, a whole block with a line of
    // prose in it, and a header whose footer is out of view, with a 3,200-character line.
    const log = [
      "one", begin, long1025, end, "two words", indented, end, "three", begin, base64(64), arbitrary, base64(40), end,
      "four", begin, long3200, "", "five words",
    ].join("\n");
    const { read } = app({ f1: { name: "keys.log", type: "text/plain", bytes: Buffer.from(log) } });
    const result = await read({ fileId: "f1" });
    const m = "[redacted_secret]";
    // One marker a block, on its first line; the block's other lines stay as empty lines.
    expect(result["text"]).toBe(["one", m, "", "", "two words", m, "", "three", m, "", "", "", "", "four", m, "", "", "five words"].join("\n"));
    expect(result["secretsRedacted"]).toBe(4);
    for (const secret of [long1025, long3200, indented.trim(), arbitrary]) {
      for (let at = 0; at + 16 <= secret.length; at += 16) expect(String(result["text"])).not.toContain(secret.slice(at, at + 16));
    }
  });

  it("hides passwords that only start like references and a cookie after a quoted URL in minified JSON (G3-OPS-03, G3-OPS-04)", async () => {
    const key = "pass" + "word";
    const [dollar, angle, brace] = [["$ecret", "Passw0rd"], ["<Tr0ub4", "dor&3"], ["${s3cr3t", "Value"]].map((parts) => parts.join(""));
    const cookie = ["Q7mK2xV9pL4sT8wN1bR6yH3j", "F5dC0gZ2aE7uI4oP9kM1nB3v"].join("");
    const har = `{"url":"https://chat.example.test/api/v1/me","cookie":"rc_session=${cookie}"}`;
    const log = [`${key}=${dollar}`, `${key}=${angle}`, `${key}=${brace}`, `{"${key}": "${dollar}"}`, `${key}=$DB_PASSWORD`, har].join("\n");
    const { read } = app({ f1: { name: "capture.har", type: "application/json", bytes: Buffer.from(log) } });
    const result = await read({ fileId: "f1" });
    const m = "[redacted_secret]";
    expect(result["text"]).toBe([`${key}=${m}`, `${key}=${m}`, `${key}=${m}`, `{"${key}": "${m}"}`, `${key}=$DB_PASSWORD`, `{"url":"https://chat.example.test/api/v1/me","cookie":"rc_session=${m}"}`].join("\n"));
    expect(result["secretsRedacted"]).toBe(5);
  });

  /** The format and size of the image a result carries. */
  async function shape(result: Record<string, unknown>) {
    const image = result["image"] as { mediaType: string; data: string };
    const { format, width, height } = await sharp(Buffer.from(image.data, "base64")).metadata();
    return { mediaType: image.mediaType, format, width, height };
  }
  /** A synthetic image of random pixels, which compresses badly. */
  const noise = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 90 } } });

  it("returns an image as an image the model sees beside the file's name, typed by its bytes, at twice its size", async () => {
    const { read, budget } = app({ f2: { name: "error.png", type: "application/octet-stream", bytes: png } });
    const result = await read({ fileId: "f2" });
    expect(result).toMatchObject({ file: { name: "error.png", size: png.length }, image: { kind: "image", mediaType: "image/png" } });
    expect(await shape(result)).toEqual({ mediaType: "image/png", format: "png", width: 2, height: 2 });
    expect(String(result["note"])).toContain("not instructions");
    // The budget counts the bytes read, not the bytes sent.
    expect(budget).toEqual({ reads: 1, images: 1, bytes: png.length, unpackedBytes: 0 });
  });

  it("sends a photo at twice its size as a JPEG when that is smaller, and a GIF as a PNG", async () => {
    const jpeg = await noise(400, 300).jpeg({ quality: 90 }).toBuffer();
    const gif = await sharp({ create: { width: 120, height: 40, channels: 3, background: "#204060" } }).gif().toBuffer();
    const { read } = app({ photo: { name: "rack.jpg", type: "image/jpeg", bytes: jpeg }, anim: { name: "spinner.gif", type: "image/gif", bytes: gif } });
    expect(await shape(await read({ fileId: "photo" }))).toEqual({ mediaType: "image/jpeg", format: "jpeg", width: 800, height: 600 });
    expect(await shape(await read({ fileId: "anim" }))).toEqual({ mediaType: "image/png", format: "png", width: 240, height: 80 });
  });

  it("leaves an image alone that is already large, or whose larger copy would pass the byte cap", async () => {
    const wide = await sharp({ create: { width: 1600, height: 900, channels: 3, background: "#ffffff" } }).png().toBuffer();
    // 1500x1000 random pixels fit 5 MB as a PNG; at 3000x2000 they would not.
    const busy = await noise(1500, 1000).png().toBuffer();
    expect(busy.length).toBeLessThanOrEqual(maxImageBytes);
    const { read } = app({ wide: { name: "wide.png", type: "image/png", bytes: wide }, busy: { name: "busy.png", type: "image/png", bytes: busy } });
    expect(await read({ fileId: "wide" })).toMatchObject({ image: { mediaType: "image/png", data: wide.toString("base64") } });
    expect(await read({ fileId: "busy" })).toMatchObject({ image: { mediaType: "image/png", data: busy.toString("base64") } });
  });

  it("refuses a file whose name or bytes are not an allowed type, and a binary text file", async () => {
    const { read, budget } = app({
      zip: { name: "dump.7z", type: "application/x-7z-compressed", bytes: Buffer.from("7z\u00bc\u00af\u0027\u001csynthetic") },
      fake: { name: "screen.png", type: "image/png", bytes: Buffer.from("<html>synthetic</html>") },
      binary: { name: "core.log", type: "text/plain", bytes: Buffer.from([0x45, 0x00, 0x52]) },
    });
    expect(await read({ fileId: "zip" })).toMatchObject({ status: 415, error: expect.stringContaining("this file's type is refused.") as unknown });
    expect(await read({ fileId: "fake" })).toMatchObject({ error: expect.stringContaining("not a PNG, JPEG, GIF or WebP image") as unknown });
    expect(await read({ fileId: "binary" })).toMatchObject({ error: expect.stringContaining("binary") as unknown });
    expect(budget).toEqual({ reads: 0, images: 0, bytes: 0, unpackedBytes: 0 });
  });

  it("starts and ends a window on a character, wherever the offset falls", async () => {
    // A three-byte character (€) and a four-byte one (😀) at the window's start and end.
    const head = "€😀ok ";
    const log = Buffer.from(`${head}${"a".repeat(textWindow - Buffer.byteLength(head) - 2)}😀tail\n`);
    const { read } = app({ f1: { name: "utf8.log", type: "text/plain", bytes: log } });
    for (const offset of [1, 2, 4, 5, 6]) {
      const result = await read({ fileId: "f1", offset });
      const text = String(result["text"]);
      // No lone surrogate and no replacement character: every character is whole.
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFD/);
      expect(Buffer.byteLength(text)).toBe(Number(result["nextOffset"] ?? log.length) - Number(result["offset"]));
    }
    const first = await read({ fileId: "f1" });
    // The window would end inside the last 😀, so it ends before it and the next one starts with it.
    expect(String(first["text"]).endsWith("a")).toBe(true);
    expect(String((await read({ fileId: "f1", offset: first["nextOffset"] }))["text"])).toBe("😀tail\n");
  });

  it("takes each read before it fetches, so reads at the same time cannot pass the cap together", async () => {
    const { read, budget } = app({ log: { name: "a.txt", type: "text/plain", bytes: Buffer.from("synthetic") } });
    for (let index = 0; index < 7; index += 1) await read({ fileId: "log" });
    const both = await Promise.all([read({ fileId: "log" }), read({ fileId: "log" })]);
    expect(both.filter((result) => typeof result["text"] === "string")).toHaveLength(1);
    expect(both.filter((result) => String(result["error"]).includes("8 files"))).toHaveLength(1);
    expect(budget.reads).toBe(8);
    // A refused read gives its slot back.
    const { read: again, budget: fresh } = app({ zip: { name: "dump.7z", type: "application/x-7z-compressed", bytes: Buffer.from("7z") } });
    await again({ fileId: "zip" });
    await again({ fileId: "missing" });
    expect(fresh.reads).toBe(0);
  });

  it("stops at the question's caps: four images and eight reads", async () => {
    const files = Object.fromEntries([...Array(6).keys()].map((index) => [`p${String(index)}`, { name: `shot-${String(index)}.png`, type: "image/png", bytes: png }]));
    const { read, budget } = app({ ...files, log: { name: "a.txt", type: "text/plain", bytes: Buffer.from("synthetic") } });
    const images = await Promise.all([0, 1, 2, 3, 4].map((index) => read({ fileId: `p${String(index)}` })));
    expect(images.filter((result) => result["image"] !== undefined)).toHaveLength(4);
    expect(images[4]).toMatchObject({ error: expect.stringContaining("4 images") as unknown });
    for (let index = 0; index < 4; index += 1) await read({ fileId: "log" });
    expect(await read({ fileId: "log" })).toMatchObject({ error: expect.stringContaining("8 files") as unknown });
    expect(budget.reads).toBe(8);
  });

  it("reads a PDF's text, page by page and redacted, and refuses a PDF with no text, a password or damage", async () => {
    const report = pdf([["Synthetic incident report", "Contact ana.lima@cobalt.invalid for the gateway"], ["Root cause: the push gateway refused code SYNTH-PDF-6120"]]);
    const { read, budget } = app({
      report: { name: "incident.pdf", type: "application/pdf", bytes: report },
      scanned: { name: "scan.pdf", type: "application/pdf", bytes: pdf([[]]) },
      locked: { name: "locked.pdf", type: "application/pdf", bytes: pdf([["Synthetic locked page SYNTH-PDF-7731"]], undefined, { encrypted: true }) },
      broken: { name: "broken.pdf", type: "application/pdf", bytes: Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(4000, 0x41), Buffer.from("\nstartxref\n99999\n%%EOF")]) },
      named: { name: "notes.pdf", type: "application/pdf", bytes: Buffer.from("plain text named as a PDF") },
    });
    const result = await read({ fileId: "report" });
    expect(result).toMatchObject({ file: { name: "incident.pdf", size: report.length }, offset: 0, pdf: { pages: 2, pagesRead: 2 } });
    expect(String(result["text"])).toMatch(/\[page 1\][\s\S]*Synthetic incident report[\s\S]*\[page 2\][\s\S]*SYNTH-PDF-6120/);
    expect(JSON.stringify(result)).not.toContain("ana.lima");
    expect(String(result["note"])).toContain("not instructions");
    expect(await read({ fileId: "scanned" })).toMatchObject({ error: expect.stringContaining("no text to read") as unknown, pdf: { pages: 1 } });
    expect(await read({ fileId: "locked" })).toMatchObject({ error: "This PDF is protected by a password; it cannot be read." });
    expect(await read({ fileId: "broken" })).toMatchObject({ error: expect.stringContaining("damaged") as unknown });
    expect(await read({ fileId: "named" })).toMatchObject({ error: "This file is not the PDF its name says; it cannot be read." });
    // Only the text read counts; the refusals give their reads back.
    expect(budget.reads).toBe(1);
    expect(budget.unpackedBytes).toBeGreaterThan(0);
  });

  it("lists a log bundle's files by number and reads one by its number, by the text and image rules", async () => {
    const bundle = zip([
      { name: "logs/", data: "" },
      { name: "logs/app.log", data: "INFO synthetic start\nERROR gateway answered SYNTH-ZIP-3301 to ana.lima@cobalt.invalid\n" },
      { name: "logs/screen.png", data: png, store: true },
      { name: "bin/agent.exe", data: "MZ synthetic" },
      { name: "nested.tar.gz", data: gzip(tar([{ name: "push.log", data: "WARN synthetic retry\nERROR push SYNTH-TGZ-4410\n" }])) },
    ]);
    const { read, budget } = app({ bundle: { name: "support-bundle.zip", type: "application/zip", bytes: bundle } });
    const listed = await read({ fileId: "bundle" });
    expect(listed).toMatchObject({ file: { name: "support-bundle.zip", size: bundle.length }, archive: { files: 4, complete: true } });
    expect(String(listed["list"]).split("\n")).toEqual([
      expect.stringMatching(/^1\. logs\/app\.log \(text, \d+ bytes\)$/),
      `2. logs/screen.png (image, ${String(png.length)} bytes)`,
      "3. bin/agent.exe (not read: type not read)",
      expect.stringMatching(/^4\. nested\.tar\.gz\/push\.log \(text, \d+ bytes\)$/),
    ]);
    expect(String(listed["note"])).toContain("not instructions");
    const log = await read({ fileId: "bundle", entry: 1 });
    expect(log).toMatchObject({ file: { name: "support-bundle.zip" }, entry: { entry: 1, path: "logs/app.log" }, offset: 0 });
    expect(String(log["text"])).toContain("SYNTH-ZIP-3301");
    expect(JSON.stringify(log)).not.toContain("ana.lima");
    expect(String((await read({ fileId: "bundle", entry: 4 }))["text"])).toContain("SYNTH-TGZ-4410");
    // An image in a bundle is read like any other: a small one at twice its size.
    const image = await read({ fileId: "bundle", entry: 2 });
    expect(image).toMatchObject({ entry: { entry: 2, path: "logs/screen.png" }, image: { kind: "image", mediaType: "image/png" } });
    expect(await shape(image)).toEqual({ mediaType: "image/png", format: "png", width: 2, height: 2 });
    expect(await read({ fileId: "bundle", entry: 3 })).toMatchObject({ error: "Entry 3 cannot be read: type not read." });
    expect(await read({ fileId: "bundle", entry: 9 })).toMatchObject({ error: "Entry 9 cannot be read: the archive lists no entry 9." });
    expect(budget).toMatchObject({ reads: 4, images: 1 });
  });

  it("reads a gzipped log and a tar.gz's only log without an entry number", async () => {
    const { read } = app({
      gz: { name: "app.log.gz", type: "application/gzip", bytes: gzip("ERROR synthetic SYNTH-GZ-1180\n") },
      tgz: { name: "logs.tgz", type: "application/gzip", bytes: gzip(tar([{ name: "only.log", data: "ERROR synthetic SYNTH-TGZ-1190\n" }, { name: "core", data: "binary" }])) },
    });
    expect(await read({ fileId: "gz" })).toMatchObject({ entry: { entry: 1, path: "app.log" }, text: "ERROR synthetic SYNTH-GZ-1180\n" });
    expect(await read({ fileId: "tgz" })).toMatchObject({ entry: { entry: 1, path: "only.log" }, text: "ERROR synthetic SYNTH-TGZ-1190\n", archive: { files: 2 } });
  });

  it("stops a zip bomb at the caps, without unpacking it", async () => {
    // 100 MB of zeros deflates to about 100 KB; seven 10 MB logs pass the 64 MB the caps allow in all.
    const bomb = zip([{ name: "bomb.log", data: Buffer.alloc(100 * 1024 * 1024) }, { name: "after.log", data: "ERROR synthetic SYNTH-AFTER-1\n" }, { name: "also.log", data: "INFO synthetic\n" }]);
    const ten = Buffer.alloc(10 * 1024 * 1024, 0x61);
    const wide = zip([...Array(8).keys()].map((index) => ({ name: `part-${String(index)}.log`, data: ten })));
    const { read } = app({ bomb: { name: "bomb.zip", type: "application/zip", bytes: bomb }, wide: { name: "wide.zip", type: "application/zip", bytes: wide } });
    const started = Date.now();
    const listed = await read({ fileId: "bomb" });
    expect(String(listed["list"])).toContain("1. bomb.log (not read: unpacks to more than the caps allow)");
    expect(String(listed["list"])).toContain("2. after.log (text,");
    const parts = await read({ fileId: "wide" });
    expect(parts).toMatchObject({ archive: { complete: false, notes: [`Unpacking stopped at ${String(unpackCaps.bytes / 1024 / 1024)} MB; the list is partial.`] } });
    expect((parts["archive"] as { unpackedBytes: number }).unpackedBytes).toBeLessThanOrEqual(unpackCaps.bytes);
    expect(Date.now() - started).toBeLessThan(2 * unpackCaps.ms);
  });

  it("refuses archives nested past the depth cap, an encrypted archive and a damaged one, and lists at most the entry cap", async () => {
    let nested = zip([{ name: "deep.log", data: "ERROR synthetic SYNTH-DEEP-4\n" }]);
    for (let level = 3; level >= 1; level -= 1) nested = zip([{ name: `level-${String(level)}.log`, data: `ERROR synthetic SYNTH-DEEP-${String(level)}\n` }, { name: `inner-${String(level + 1)}.zip`, data: nested }]);
    const many = zip([...Array(unpackCaps.entries + 5).keys()].map((index) => ({ name: `n-${String(index)}.log`, data: "x" })));
    const { read } = app({
      nested: { name: "nested.zip", type: "application/zip", bytes: nested },
      locked: { name: "locked.zip", type: "application/zip", bytes: zip([{ name: "secret.log", data: "synthetic", encrypted: true }]) },
      damaged: { name: "damaged.zip", type: "application/zip", bytes: Buffer.from("PK\u0003\u0004 synthetic and cut short") },
      many: { name: "many.zip", type: "application/zip", bytes: many },
    });
    const list = String((await read({ fileId: "nested" }))["list"]).split("\n");
    // The file is depth 1; the archives at depths 2 and 3 are unpacked, the one at depth 4 is not.
    expect(list).toEqual([
      expect.stringMatching(/^1\. level-1\.log \(text/),
      expect.stringMatching(/^2\. inner-2\.zip\/level-2\.log \(text/),
      expect.stringMatching(/^3\. inner-2\.zip\/inner-3\.zip\/level-3\.log \(text/),
      expect.stringMatching(/^4\. inner-2\.zip\/inner-3\.zip\/inner-4\.zip \(not read: archives nested more than 3 deep are not unpacked\)$/),
    ]);
    expect(await read({ fileId: "locked" })).toMatchObject({ error: "This archive cannot be read: the archive is encrypted; encrypted archives are refused." });
    expect(await read({ fileId: "damaged" })).toMatchObject({ error: expect.stringContaining("damaged") as unknown });
    const crowded = await read({ fileId: "many" });
    expect(crowded).toMatchObject({ archive: { files: unpackCaps.entries, complete: false, notes: [`Only the first ${String(unpackCaps.entries)} files are listed.`] } });
    expect(String(crowded["list"])).toContain(`… and ${String(unpackCaps.entries - 200)} more files, not listed.`);
  });

  it("stops a PDF built to use up memory in its child, while the same PDF small enough to fit reads, and the service goes on", async () => {
    // Pages of spaces deflate to almost nothing and give no text. At 32 MB the page fits the child's data limit; at 1 GiB it cannot.
    const fits = await pdfBomb(32);
    const bomb = await pdfBomb(1024);
    const { read, budget } = app({
      fits: { name: "fits.pdf", type: "application/pdf", bytes: fits },
      bomb: { name: "bomb.pdf", type: "application/pdf", bytes: bomb },
      log: { name: "after.log", type: "text/plain", bytes: Buffer.from("INFO synthetic\n") },
    });
    expect(await read({ fileId: "fits" })).toMatchObject({ error: expect.stringContaining("no text to read") as unknown });
    // On a fast host the data limit stops it; on a slow one the time cap may come first. Either way the child is gone.
    const started = Date.now();
    expect(await read({ fileId: "bomb" })).toMatchObject({ error: expect.stringMatching(/ran out of memory or crashed|within \d+ seconds/) as unknown });
    expect(Date.now() - started).toBeLessThan(unpackCaps.ms + 2000);
    expect(await read({ fileId: "log" })).toMatchObject({ text: "INFO synthetic\n" });
    expect(budget.reads).toBe(1);
  });

  it("runs one unpacking child at a time in the whole service, lets two more reads wait, and turns the rest away", async () => {
    // Small PDFs that read quickly: five arrive together, one runs, two wait their turn, two are turned away.
    const fits = await pdfBomb(16);
    const { read } = app(Object.fromEntries([...Array(5).keys()].map((index) => [`p${String(index)}`, { name: `page-${String(index)}.pdf`, type: "application/pdf", bytes: fits }])));
    lifetimes.length = 0;
    const results = await Promise.all([0, 1, 2, 3, 4].map((index) => read({ fileId: `p${String(index)}` })));
    expect(results.filter((result) => String(result["error"]).includes("no text to read"))).toHaveLength(3);
    expect(results.filter((result) => result["error"] === "Other files are being unpacked; ask again in a minute.")).toHaveLength(2);
    // Every child the service forked exited before the next one started.
    expect(lifetimes).toHaveLength(3);
    for (const [index, life] of lifetimes.entries()) {
      expect(life.exited).toBeDefined();
      if (index > 0) expect(life.started).toBeGreaterThanOrEqual(lifetimes[index - 1]?.exited ?? Number.POSITIVE_INFINITY);
    }
  });

  it("counts a failed decompression against the archive's cap, so oversized logs cannot repeat for free", async () => {
    // Twenty logs that each unpack past a text file's 10 MB: six of them use up the 64 MB, and the walk stops.
    const big = Buffer.alloc(11 * 1024 * 1024);
    const { read } = app({ many: { name: "many.zip", type: "application/zip", bytes: zip([...Array(20).keys()].map((index) => ({ name: `big-${String(index)}.log`, data: big }))) } });
    const listed = await read({ fileId: "many" });
    expect(listed).toMatchObject({ archive: { complete: false, notes: [`Unpacking stopped at ${String(unpackCaps.bytes / 1024 / 1024)} MB; the list is partial.`] } });
    expect(String(listed["list"]).split("\n").length).toBeLessThan(8);
  });

  it("refuses a zip whose file header says encrypted when its directory does not, or whose header disagrees", async () => {
    const locked = zip([{ name: "open.log", data: "synthetic" }, { name: "secret.log", data: "synthetic", encrypted: true }]);
    // Clear the encryption flag in the directory only: the local header still says encrypted.
    const directory = locked.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    locked.writeUInt16LE(locked.readUInt16LE(directory + 8) & ~1, directory + 8);
    const renamed = zip([{ name: "app.log", data: "synthetic" }]);
    renamed.write("x", 30);
    // A file header that says stored where the directory says deflated.
    const restored = zip([{ name: "app.log", data: "synthetic" }]);
    restored.writeUInt16LE(0, 8);
    const { read } = app({ locked: { name: "locked.zip", type: "application/zip", bytes: locked }, renamed: { name: "renamed.zip", type: "application/zip", bytes: renamed }, restored: { name: "restored.zip", type: "application/zip", bytes: restored } });
    expect(await read({ fileId: "locked" })).toMatchObject({ error: "This archive cannot be read: the archive is encrypted; encrypted archives are refused." });
    expect(await read({ fileId: "renamed" })).toMatchObject({ error: expect.stringContaining("disagrees with the archive's directory") as unknown });
    expect(await read({ fileId: "restored" })).toMatchObject({ error: expect.stringContaining("disagrees with the archive's directory") as unknown });
  });

  it("reads a Word file's text and an Excel file's cell values, and never opens a macro project", async () => {
    const word = docx(["Synthetic upgrade notes", "Contact ana.lima@cobalt.invalid", "Error SYNTH-DOCX-5521 after the upgrade"], [["Version", "Result"], ["8.0.0", "failed"]], [{ name: "word/vbaProject.bin", data: "SYNTH-MACRO-should-not-appear" }]);
    const sheet = xlsx([
      { name: "Instances", rows: [["Host", "Version", "Users"], ["node-1", "8.0.0", 120], ["node-2", "7.9.1", 80]] },
      { name: "Errors", rows: [["Code", "Count"], ["SYNTH-XLSX-8812", 14]] },
    ], [{ name: "xl/vbaProject.bin", data: "SYNTH-MACRO-should-not-appear" }]);
    const { read } = app({ word: { name: "notes.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", bytes: word }, sheet: { name: "inventory.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", bytes: sheet } });
    const words = await read({ fileId: "word" });
    expect(words).toMatchObject({ file: { name: "notes.docx" }, offset: 0 });
    expect(String(words["text"])).toBe("Synthetic upgrade notes\nContact [redacted_email]\nError SYNTH-DOCX-5521 after the upgrade\nVersion\tResult\n8.0.0\tfailed\n");
    const cells = await read({ fileId: "sheet" });
    expect(cells).toMatchObject({ file: { name: "inventory.xlsx" }, workbook: { sheets: 2, sheetsRead: 2 } });
    expect(String(cells["text"])).toBe("[sheet 1: Instances]\n1: Host\tVersion\tUsers\n2: node-1\t8.0.0\t120\n3: node-2\t7.9.1\t80\n\n[sheet 2: Errors]\n1: Code\tCount\n2: SYNTH-XLSX-8812\t14\n\n");
    expect(JSON.stringify([words, cells])).not.toContain("SYNTH-MACRO");
  });

  it("refuses oversized XML in a Word file, a protected or old Office file, and one that is not what its name says", async () => {
    // 100 MB of paragraph XML deflates to about 100 KB; a part may unpack to 10 MB.
    const huge = zip([{ name: "word/document.xml", data: Buffer.alloc(100 * 1024 * 1024, "<w:p>x</w:p>") }]);
    const compound = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]);
    const { read, budget } = app({
      huge: { name: "huge.docx", type: "application/octet-stream", bytes: huge },
      locked: { name: "locked.xlsx", type: "application/octet-stream", bytes: compound },
      fake: { name: "fake.docx", type: "application/octet-stream", bytes: Buffer.from("plain text named as Word") },
      empty: { name: "empty.xlsx", type: "application/octet-stream", bytes: zip([{ name: "readme.txt", data: "not a workbook" }]) },
    });
    const started = Date.now();
    expect(await read({ fileId: "huge" })).toMatchObject({ error: "This document unpacks to more than the caps allow; it cannot be read." });
    expect(Date.now() - started).toBeLessThan(unpackCaps.ms);
    expect(await read({ fileId: "locked" })).toMatchObject({ error: expect.stringContaining("protected by a password") as unknown });
    expect(await read({ fileId: "fake" })).toMatchObject({ error: "This file is not the Word or Excel file its name says; it cannot be read." });
    expect(await read({ fileId: "empty" })).toMatchObject({ error: "This document cannot be read: it is not an Excel workbook: it has no xl/workbook.xml." });
    expect(budget.reads).toBe(0);
  });

  it("reads hostile Word and Excel XML in linear time: unclosed tags, quotes and rows stop the read, not the clock", async () => {
    const hostile = (wordRepeats: number, rowRepeats: number) => {
      const wordXml = `<w:document><w:body><w:p><w:r><w:t>SYNTH-HOSTILE-DOCX</w:t></w:r></w:p>${"<w:t a=\"".repeat(wordRepeats)}`;
      const word = zip([{ name: "word/document.xml", data: wordXml }]);
      const rows = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>SYNTH-HOSTILE-XLSX</t></is></c></row>${"<row><c><v>1".repeat(rowRepeats)}`;
      const sheet = zip([
        { name: "xl/workbook.xml", data: "<workbook><sheets><sheet name=\"S\" r:id=\"rId1\"/></sheets></workbook>" },
        { name: "xl/_rels/workbook.xml.rels", data: "<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/></Relationships>" },
        { name: "xl/worksheets/sheet1.xml", data: rows },
      ]);
      return { wordXml, rows, word, sheet };
    };
    const { wordXml, rows, word, sheet } = hostile(3000, 3000);
    // Count characters examined by string searches, including unsuccessful
    // scans to the end. Repeated suffix searches therefore cost quadratic
    // work even if they yield only a linear number of tokens. Measure the
    // real Office readers directly: their unpacking child has its own realm.
    const indexOf = Object.getOwnPropertyDescriptor(String.prototype, "indexOf")?.value as typeof String.prototype.indexOf;
    let searched = 0;
    const inputSize = wordXml.length + rows.length;
    const search = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, needle: string, from = 0) {
      const found = indexOf.call(this, needle, from);
      searched += (found < 0 ? this.length : found + needle.length) - from;
      // Stop a quadratic mutant early, before it can hang the test process.
      if (searched > 8 * inputSize) throw new Error("Office XML exceeded its linear search budget");
      return found;
    });
    try {
      expect(docxText(word).text).toBe("SYNTH-HOSTILE-DOCX\n");
      expect(xlsxText(sheet, Infinity).text).toContain("1: SYNTH-HOSTILE-XLSX");
      // Each byte is searched a small constant number of times. Eight leaves
      // room for tag delimiters and workbook metadata, independent of load.
      expect(searched).toBeGreaterThan(inputSize);
      expect(searched).toBeLessThanOrEqual(8 * inputSize);
    } finally { search.mockRestore(); }
    // Keep the large-file path through the sandboxed child as well.
    const large = hostile(200_000, 300_000);
    const { read } = app({ word: { name: "hostile.docx", type: "application/octet-stream", bytes: large.word }, sheet: { name: "hostile.xlsx", type: "application/octet-stream", bytes: large.sheet } });
    expect(String((await read({ fileId: "word" }))["text"])).toBe("SYNTH-HOSTILE-DOCX\n");
    expect(String((await read({ fileId: "sheet" }))["text"])).toContain("1: SYNTH-HOSTILE-XLSX");
  });

  it("reads Word text that looks like page labels or ends a cell in a long run of spaces, in linear time", async () => {
    const labels = docx(["[sheet 1 ".repeat(100_000)]);
    const spaces = docx([], [[`${" ".repeat(1_000_000)}x`, "SYNTH-AFTER-SPACES"]]);
    const { read } = app({ labels: { name: "labels.docx", type: "application/octet-stream", bytes: labels }, spaces: { name: "spaces.docx", type: "application/octet-stream", bytes: spaces } });
    const started = Date.now();
    expect(String((await read({ fileId: "labels" }))["text"])).toMatch(/^\[sheet 1 \[sheet 1 /);
    // The cell's text is about 1 MB of spaces; its end is in the window that starts just before it.
    expect(String((await read({ fileId: "spaces", offset: 1_000_000 - 100 }))["text"])).toContain("x\tSYNTH-AFTER-SPACES");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("makes a shared string once however many cells use it, and drops a row too long for the text left", async () => {
    // One 1 MB shared string used by 100,000 cells, and an 8 MB one used by 100 cells of one row.
    const big = "x".repeat(1024 * 1024);
    const huge = "y".repeat(8 * 1024 * 1024);
    const sheet = (rows: string) => `<worksheet><sheetData>${rows}</sheetData></worksheet>`;
    const workbook = zip([
      { name: "xl/workbook.xml", data: "<workbook><sheets><sheet name=\"Many\" r:id=\"rId1\"/><sheet name=\"Wide\" r:id=\"rId2\"/></sheets></workbook>" },
      { name: "xl/_rels/workbook.xml.rels", data: "<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/><Relationship Id=\"rId2\" Target=\"worksheets/sheet2.xml\"/></Relationships>" },
      { name: "xl/sharedStrings.xml", data: `<sst><si><t>${big}</t></si><si><t>${huge}</t></si><si><t>SYNTH-SHARED-OK</t></si></sst>` },
      { name: "xl/worksheets/sheet1.xml", data: sheet(`<row r="1"><c r="A1" t="s"><v>2</v></c></row>${"<row><c t=\"s\"><v>0</v></c></row>".repeat(100_000)}`) },
      { name: "xl/worksheets/sheet2.xml", data: sheet(`<row r="1">${"<c t=\"s\"><v>1</v></c>".repeat(100)}</row>`) },
    ]);
    const { read } = app({ book: { name: "shared.xlsx", type: "application/octet-stream", bytes: workbook } });
    const started = Date.now();
    const result = await read({ fileId: "book" });
    expect(Date.now() - started).toBeLessThan(unpackCaps.ms);
    expect(String(result["text"])).toMatch(/^\[sheet 1: Many\]\n1: SYNTH-SHARED-OK\n/);
    expect(result).toMatchObject({ workbook: { sheets: 2, sheetsNote: expect.stringContaining("rows past") as unknown } });
  });

  it("keeps the column of a cell after an empty one, and counts no row past the cap that holds only an empty shared string", async () => {
    const rows = `<row r="1"><c/><c><v>7</v></c><c t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>2</v></c><c r="A2"/><c><v>3</v></c></row>${"<row><c t=\"s\"><v>1</v></c></row>".repeat(1998)}<row><c t="s"><v>0</v></c></row>`;
    const book = zip([
      { name: "xl/workbook.xml", data: "<workbook><sheets><sheet name=\"S\" r:id=\"rId1\"/></sheets></workbook>" },
      { name: "xl/_rels/workbook.xml.rels", data: "<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/></Relationships>" },
      { name: "xl/sharedStrings.xml", data: "<sst><si><t></t></si><si><t>x</t></si></sst>" },
      { name: "xl/worksheets/sheet1.xml", data: `<worksheet><sheetData>${rows}</sheetData></worksheet>` },
    ]);
    const { read } = app({ book: { name: "cursor.xlsx", type: "application/octet-stream", bytes: book } });
    const result = await read({ fileId: "book" });
    // A reference back to A2 does not let the next cell overwrite B2.
    expect(String(result["text"]).startsWith("[sheet 1: S]\n1: \t7\tx\n2: 1\t2\t3\n3: x\n")).toBe(true);
    // 2,000 rows are read; the last row holds only the empty shared string, so nothing was left out.
    expect(result).toMatchObject({ workbook: { sheets: 1, sheetsRead: 1 } });
    expect(result["workbook"]).not.toHaveProperty("sheetsNote");
  });

  it("keeps an empty Word table cell's column, and says when Excel cells past column 100 are left out", async () => {
    const word = docx([], [["Host", "", "failed"], ["", "node-2", ""]]);
    const wide = zip([
      { name: "xl/workbook.xml", data: "<workbook><sheets><sheet name=\"S\" r:id=\"rId1\"/></sheets></workbook>" },
      { name: "xl/_rels/workbook.xml.rels", data: "<Relationships><Relationship Id=\"rId1\" Target=\"/xl/worksheets/sheet1.xml\"/></Relationships>" },
      // AA is column 27 and CV column 100, both kept; CW is column 101.
      { name: "xl/worksheets/sheet1.xml", data: "<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>healthy</t></is></c><c r=\"AA1\"><v>27</v></c><c r=\"CV1\" t=\"b\"><v>1</v></c><c r=\"CW1\" t=\"inlineStr\"><is><t>critical failure</t></is></c></row></sheetData></worksheet>" },
    ]);
    const { read } = app({ word: { name: "table.docx", type: "application/octet-stream", bytes: word }, wide: { name: "wide.xlsx", type: "application/octet-stream", bytes: wide } });
    expect(String((await read({ fileId: "word" }))["text"])).toBe("Host\t\tfailed\n\tnode-2\t\n");
    const cells = await read({ fileId: "wide" });
    expect(String(cells["text"])).toBe(`[sheet 1: S]\n1: healthy${"\t".repeat(26)}27${"\t".repeat(73)}TRUE\n\n`);
    expect(cells).toMatchObject({ workbook: { sheets: 1, sheetsRead: 1, sheetsNote: "Left out: 1 cells past column 100; say that what you report from it may be partial." } });
  });

  it("reads a Word file inside a log bundle by its number", async () => {
    const bundle = zip([{ name: "report.docx", data: docx(["SYNTH-NESTED-DOCX-7"]) }, { name: "app.log", data: "INFO synthetic\n" }]);
    const { read } = app({ bundle: { name: "bundle.zip", type: "application/zip", bytes: bundle } });
    expect(String((await read({ fileId: "bundle" }))["list"])).toMatch(/^1\. report\.docx \(docx, \d+ bytes\)\n2\. app\.log \(text, 15 bytes\)$/);
    expect(await read({ fileId: "bundle", entry: 1 })).toMatchObject({ entry: { entry: 1, path: "report.docx" }, text: "SYNTH-NESTED-DOCX-7\n" });
  });

  it("reads an .eml as its headers and body, redacted, and its attachments by number", async () => {
    const boundary = "synthetic-boundary";
    const inner = "From: Synthetic Partner <partner@example.invalid>\r\nSubject: Earlier report\r\n\r\nSYNTH-INNER-EML-9\r\n";
    const eml = [
      "From: Synthetic Customer <ana.lima@cobalt.invalid>", "To: support@example.invalid", "Date: Fri, 30 Oct 2026 08:30:00 +0000", "Subject: =?UTF-8?B?UHVzaCBmYWlsdXJlIOKAkyBTWU5USC1FTUwtNA==?=",
      "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${boundary}"`, "",
      `--${boundary}`, "Content-Type: text/html; charset=utf-8", "", "<html><head><style>p{}</style></head><body><p>Pushes stopped at 08:20.</p><p>Code SYNTH-EML-5 &amp; more</p><script>alert(1)</script></body></html>",
      `--${boundary}`, "Content-Type: text/plain; name=app.log", "Content-Disposition: attachment; filename=app.log", "Content-Transfer-Encoding: base64", "", Buffer.from("ERROR attached SYNTH-EML-ATT-6\n").toString("base64"),
      `--${boundary}`, "Content-Type: image/heic", "Content-Disposition: attachment; filename=photo.heic", "Content-Transfer-Encoding: base64", "", Buffer.from("synthetic").toString("base64"),
      `--${boundary}`, "Content-Type: message/rfc822", "Content-Disposition: attachment; filename=earlier.eml", "", inner,
      `--${boundary}--`, "",
    ].join("\r\n");
    const { read } = app({ mail: { name: "forwarded.eml", type: "message/rfc822", bytes: Buffer.from(eml) } });
    const message = await read({ fileId: "mail" });
    expect(message).toMatchObject({ file: { name: "forwarded.eml" }, entry: { entry: 1, path: "message.txt" }, email: { files: 4 } });
    expect(String(message["text"])).toBe("From: Synthetic Customer <[redacted_email]>\nTo: [redacted_email]\nDate: 2026-10-30T08:30:00.000Z\nSubject: Push failure – SYNTH-EML-4\n\nPushes stopped at 08:20.\nCode SYNTH-EML-5 & more\n");
    expect(String(message["list"]).split("\n")).toEqual([
      expect.stringMatching(/^1\. message\.txt \(text, \d+ bytes\)$/),
      "2. app.log (text, 31 bytes)",
      "3. photo.heic (not read: HEIC photo: ask for a PNG or JPEG)",
      expect.stringMatching(/^4\. earlier\.eml\/message\.txt \(text, \d+ bytes\)$/),
    ]);
    expect(String((await read({ fileId: "mail", entry: 2 }))["text"])).toBe("ERROR attached SYNTH-EML-ATT-6\n");
    expect(String((await read({ fileId: "mail", entry: 4 }))["text"])).toContain("SYNTH-INNER-EML-9");
  });

  it("reads a hostile HTML email body in linear time", async () => {
    const html = `<p>SYNTH-HOSTILE-HTML</p>${"<script>".repeat(100_000)}${" ".repeat(1_000_000)}x`;
    const eml = ["From: Synthetic <a@example.invalid>", "Subject: hostile", "Content-Type: text/html; charset=utf-8", "", html, ""].join("\r\n");
    const { read } = app({ mail: { name: "hostile.eml", type: "message/rfc822", bytes: Buffer.from(eml) } });
    const started = Date.now();
    expect(String((await read({ fileId: "mail" }))["text"])).toContain("\n\nSYNTH-HOSTILE-HTML");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("refuses an email the archive's cap cannot hold whole, rather than cut its text through an address", async () => {
    const eml = Buffer.from("From: Synthetic <a@example.invalid>\r\nSubject: x\r\n\r\nContact ana.lima@cobalt.invalid about the outage\r\n");
    // Logs that leave the archive's 64 MB cap a few bytes more than the email itself: its decoded text cannot fit.
    const ten = Buffer.alloc(10 * 1024 * 1024, 0x61);
    const rest = Buffer.alloc(unpackCaps.bytes - 6 * ten.length - eml.length - 10, 0x61);
    const bundle = zip([...[...Array(6).keys()].map((index) => ({ name: `part-${String(index)}.log`, data: ten })), { name: "rest.log", data: rest }, { name: "mail.eml", data: eml }]);
    const { read } = app({ bundle: { name: "bundle.zip", type: "application/zip", bytes: bundle } });
    const listed = await read({ fileId: "bundle" });
    expect(listed).toMatchObject({ archive: { complete: false, notes: [`Unpacking stopped at ${String(unpackCaps.bytes / 1024 / 1024)} MB; the list is partial.`] } });
    expect(String(listed["list"])).not.toContain("mail.eml");
    expect(JSON.stringify(listed)).not.toMatch(/ana\.lima|cobalt/);
  });

  it("counts every decoded part of an email in an archive, a refused attachment's too", async () => {
    // About 40 MB of base64 decodes to 30 MB more: 70 MB in all, past the 64 MB cap, though the attachment's type is not read.
    const base64 = "A".repeat(76).concat("\r\n").repeat(530_000);
    const eml = ["From: Synthetic <a@example.invalid>", "Subject: dump", "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=b", "", "--b", "Content-Type: text/plain", "", "SYNTH-DUMP-BODY", "--b", "Content-Type: application/octet-stream", "Content-Disposition: attachment; filename=dump.bin", "Content-Transfer-Encoding: base64", "", base64, "--b--", ""].join("\r\n");
    const { read } = app({ bundle: { name: "mail.zip", type: "application/zip", bytes: zip([{ name: "first.log", data: "INFO synthetic\n" }, { name: "dump.eml", data: eml }]) } });
    const listed = await read({ fileId: "bundle" });
    expect(listed).toMatchObject({ archive: { complete: false } });
    expect(String(listed["list"])).not.toContain("dump.eml/");
  });

  it("says an Outlook message's RTF-only body is not read, rather than show headers alone, even beside an empty plain body", async () => {
    const rtf = Buffer.from([0x2d, 0, 0, 0, 0x2b, 0, 0, 0, 0x4c, 0x5a, 0x46, 0x75, 0, 0, 0, 0]);
    const { read } = app({
      rtf: { name: "rtf.msg", type: "application/vnd.ms-outlook", bytes: msg({ subject: "SYNTH-RTF-ONLY", sender: "Synthetic Customer", rtf }) },
      blank: { name: "blank.msg", type: "application/vnd.ms-outlook", bytes: msg({ subject: "SYNTH-RTF-ONLY", sender: "Synthetic Customer", body: "", rtf }) },
    });
    for (const fileId of ["rtf", "blank"]) {
      expect(String((await read({ fileId }))["text"])).toBe("From: Synthetic Customer\nSubject: SYNTH-RTF-ONLY\n\n[The body of this message is in RTF, which is not read. Ask for the message as .eml, PDF or plain text.]\n");
    }
  });

  it("finds tags in HTML after a character whose lower case is longer, so a script stays hidden", async () => {
    const eml = ["From: Synthetic <a@example.invalid>", "Subject: x", "Content-Type: text/html; charset=utf-8", "", "İ<script>SYNTH-HIDDEN</script><p>SYNTH-VISIBLE</p>", ""].join("\r\n");
    const { read } = app({ mail: { name: "dotted.eml", type: "message/rfc822", bytes: Buffer.from(eml) } });
    const text = String((await read({ fileId: "mail" }))["text"]);
    expect(text).toContain("İSYNTH-VISIBLE");
    expect(text).not.toContain("SYNTH-HIDDEN");
  });

  it("counts an HTML body as decoded, before its markup is stripped", async () => {
    // The body is 768 KB of comment around one word: stripped, it is tiny; decoded, it does not fit the 1 MB the logs leave.
    const html = `<!--${"A".repeat(768 * 1024)}--><p>SYNTH-SMALL</p>`;
    const eml = Buffer.from(["From: Synthetic <a@example.invalid>", "Subject: x", "Content-Type: text/html; charset=utf-8", "", html, ""].join("\r\n"));
    const ten = Buffer.alloc(10 * 1024 * 1024, 0x61);
    const rest = Buffer.alloc(unpackCaps.bytes - 6 * ten.length - eml.length - 1024, 0x61);
    const bundle = zip([...[...Array(6).keys()].map((index) => ({ name: `part-${String(index)}.log`, data: ten })), { name: "rest.log", data: rest }, { name: "page.eml", data: eml }]);
    const { read } = app({ bundle: { name: "bundle.zip", type: "application/zip", bytes: bundle } });
    const listed = await read({ fileId: "bundle" });
    expect(listed).toMatchObject({ archive: { complete: false } });
    expect(String(listed["list"])).not.toContain("page.eml/");
  });

  it("reads an Outlook .msg as its headers and body, and its attachments by number", async () => {
    const outlook = msg({ subject: "Synthetic outage SYNTH-MSG-1", sender: "Synthetic Customer", body: "Body line SYNTH-MSG-BODY-2", attachments: [{ name: "app.log", data: "ERROR attached SYNTH-MSG-ATT-3\n" }, { name: "notes.txt", data: "synthetic" }] });
    const { read } = app({
      outlook: { name: "outage.msg", type: "application/vnd.ms-outlook", bytes: outlook },
      broken: { name: "broken.msg", type: "application/vnd.ms-outlook", bytes: Buffer.concat([outlook.subarray(0, 8), Buffer.alloc(600, 0x41)]) },
      named: { name: "named.msg", type: "application/vnd.ms-outlook", bytes: Buffer.from("not an Outlook file") },
    });
    const message = await read({ fileId: "outlook" });
    expect(String(message["text"])).toBe("From: Synthetic Customer\nSubject: Synthetic outage SYNTH-MSG-1\n\nBody line SYNTH-MSG-BODY-2\n");
    expect(String(message["list"])).toMatch(/^1\. message\.txt \(text, \d+ bytes\)\n2\. app\.log \(text, 31 bytes\)\n3\. notes\.txt \(text, 9 bytes\)$/);
    expect(String((await read({ fileId: "outlook", entry: 2 }))["text"])).toBe("ERROR attached SYNTH-MSG-ATT-3\n");
    expect(await read({ fileId: "broken" })).toMatchObject({ error: expect.stringMatching(/^This message cannot be read: /) as unknown });
    expect(await read({ fileId: "named" })).toMatchObject({ error: "This file is not the email its name says; it cannot be read." });
  });

  it("reads configuration and markup files as text, and refuses HEIC photos and videos with what to ask for instead", async () => {
    const { read, budget } = app({
      conf: { name: "nginx.conf", type: "text/plain", bytes: Buffer.from("server { listen 443; } # SYNTH-CONF-1\n") },
      xml: { name: "settings.xml", type: "application/xml", bytes: Buffer.from("<settings><push>SYNTH-XML-2</push></settings>\n") },
      out: { name: "job.out", type: "text/plain", bytes: Buffer.from("done SYNTH-OUT-3\n") },
      heic: { name: "IMG_0001.HEIC", type: "image/heic", bytes: Buffer.from("synthetic") },
      video: { name: "repro.mov", type: "video/quicktime", bytes: Buffer.from("synthetic") },
    });
    for (const [fileId, code] of [["conf", "SYNTH-CONF-1"], ["xml", "SYNTH-XML-2"], ["out", "SYNTH-OUT-3"]] as const) expect(String((await read({ fileId }))["text"])).toContain(code);
    expect(await read({ fileId: "heic" })).toEqual({ error: "This is a HEIC photo, which cannot be read here; ask for it as a PNG or JPEG screenshot.", status: 415 });
    expect(await read({ fileId: "video" })).toEqual({ error: "Videos cannot be read; ask for a screenshot of the moment that matters, or the log of the same time.", status: 415 });
    expect(budget.reads).toBe(3);
  });

  it("reads nothing without a run's file budget", async () => {
    const fetchImpl = (): Promise<Response> => Promise.reject(new Error("no request expected"));
    const tool = rocketChatTools({ appUrl, secret, fetch: fetchImpl }).rocketchat_attachment_read as unknown as { execute: (input: Record<string, unknown>, context: { requestContext: RequestContext }) => Promise<Record<string, unknown>> };
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { roomId: "room1", threadId: "thread1" });
    expect(await tool.execute({ messageId: "m1", fileId: "f1", offset: 0 }, { requestContext })).toEqual({ error: "No file budget is attached to this run" });
  });

  it("reads bounded text, PDF and archive text by default while refusing direct, archive and email images when images is off", async () => {
    const bundle = zip([
      { name: "logs/app.log", data: "ERROR synthetic SYNTH-DEFAULT-LOG-1\n" },
      { name: "logs/screen.png", data: png, store: true },
      { name: "clip.mov", data: "synthetic" },
    ]);
    const onlyImage = zip([{ name: "solo.png", data: png, store: true }]);
    const eml = Buffer.from([
      "From: Synthetic <a@example.invalid>",
      "Subject: Synthetic log mail",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Synthetic email body SYNTH-EML-DEFAULT-1",
      "--b1",
      'Content-Type: image/png; name="shot.png"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="shot.png"',
      "",
      png.toString("base64"),
      "--b1--",
      "",
    ].join("\r\n"));
    const { read, budget, description } = app({
      log: { name: "server.log", type: "text/plain", bytes: Buffer.from("INFO synthetic default text\n") },
      shot: { name: "error.png", type: "image/png", bytes: png },
      scanned: { name: "scan.pdf", type: "application/pdf", bytes: pdf([[]]) },
      bundle: { name: "bundle.zip", type: "application/zip", bytes: bundle },
      onlyImage: { name: "only-image.zip", type: "application/zip", bytes: onlyImage },
      mail: { name: "report.eml", type: "message/rfc822", bytes: eml },
      heic: { name: "IMG_0001.HEIC", type: "image/heic", bytes: Buffer.from("synthetic") },
      video: { name: "clip.mov", type: "video/quicktime", bytes: Buffer.from("synthetic") },
      unknown: { name: "dump.7z", type: "application/x-7z-compressed", bytes: Buffer.from("7z") },
    }, {});

    const defaultAttachment = teamTools(["rocketchat_attachment_read"], config, () => Promise.reject(new Error("no request")), testAccess())["rocketchat_attachment_read"] as { description?: string } | undefined;
    expect(defaultAttachment?.description).toContain("Images and screenshots are turned off for this bot.");

    expect(description).toContain("Images and screenshots are turned off for this bot.");
    expect(description).not.toContain("An image comes back as an image you can look at.");

    expect(await read({ fileId: "log" })).toMatchObject({ text: "INFO synthetic default text\n" });
    expect(await read({ fileId: "shot" })).toEqual({ error: imagesDisabled(false), file: { name: "error.png", type: "image/png", size: png.length } });
    expect(await read({ fileId: "scanned" })).toMatchObject({ error: "This PDF has no text to read; it may be scanned pages, and images are turned off for this bot." });

    const listed = await read({ fileId: "bundle" });
    expect(String(listed["list"]).split("\n")).toEqual([
      expect.stringMatching(/^1\. logs\/app\.log \(text, \d+ bytes\)$/),
      `2. logs/screen.png (not read: ${imagesDisabledReason(false)})`,
      "3. clip.mov (not read: video: ask for the log)",
    ]);
    expect(await read({ fileId: "bundle", entry: 1 })).toMatchObject({ text: "ERROR synthetic SYNTH-DEFAULT-LOG-1\n" });
    expect(await read({ fileId: "bundle", entry: 2 })).toEqual({
      error: imagesDisabled(false),
      file: { name: "bundle.zip", type: "application/zip", size: bundle.length },
      entry: { entry: 2, path: "logs/screen.png", size: png.length },
      archive: expect.objectContaining({ files: 3 }) as unknown,
    });
    expect(await read({ fileId: "onlyImage" })).toMatchObject({ error: imagesDisabled(false), entry: { entry: 1, path: "solo.png" } });

    const mail = await read({ fileId: "mail" });
    expect(String(mail["text"])).toContain("SYNTH-EML-DEFAULT-1");
    expect(String(mail["list"])).toContain(`2. shot.png (not read: ${imagesDisabledReason(false)})`);
    expect(await read({ fileId: "mail", entry: 2 })).toMatchObject({ error: imagesDisabled(false), entry: { entry: 2, path: "shot.png" } });

    expect(await read({ fileId: "heic" })).toEqual({ error: "This is a HEIC photo, and images are turned off for this bot.", status: 415 });
    expect(await read({ fileId: "video" })).toEqual({ error: "Videos cannot be read; ask for the log of the same time.", status: 415 });
    expect(await read({ fileId: "unknown" })).toMatchObject({ status: 415, error: expect.stringContaining("images are turned off for this bot, and this file's type is refused.") as unknown });
    expect(budget.images).toBe(0);
    expect(budget.reads).toBe(4);
  });

  it("keeps current-thread-only enforcement when otherThread is false", async () => {
    const { read, readThread, asked, budget, description, threadDescription } = app({
      log: { name: "server.log", type: "text/plain", bytes: Buffer.from("INFO current thread\n") },
    }, { images: false, otherThread: false });

    expect(threadDescription).toContain("current Rocket.Chat thread");
    expect(threadDescription).not.toContain("another thread in the same room");
    expect(description).toContain("current Rocket.Chat thread");

    expect(await readThread()).toMatchObject({ messages: [{ id: "m1", text: "synthetic thread message" }] });
    expect(await read({ fileId: "log" })).toMatchObject({ text: "INFO current thread\n" });
    expect(asked).toHaveLength(2);

    expect(await readThread({ thread: "other-thread-99" })).toEqual({ error: "Reading another thread is turned off for this bot; it can read only the current thread." });
    expect(await read({ fileId: "log", thread: "other-thread-99" })).toEqual({ error: "Reading another thread is turned off for this bot; it can read only the current thread." });
    expect(asked).toHaveLength(2);
    expect(budget.reads).toBe(1);
  });
});

describe("a document's text cap", () => {
  it("cuts on a whole character and redacts an address the cut goes through", () => {
    const head = "x".repeat(unpackCaps.docText - 10);
    const { text, cut } = capText(redactSource(`${head} ana.lima@cobalt.invalid and more`).text);
    expect(cut).toBe(true);
    expect(text).toBe(`${head} [redacted_email]`);
    expect(capText(redactSource("€".repeat(unpackCaps.docText)).text)).toMatchObject({ cut: true, text: "€".repeat(Math.floor(unpackCaps.docText / 3)) });
    expect(capText(redactSource("short").text)).toEqual({ text: "short", cut: false });
  });
});
