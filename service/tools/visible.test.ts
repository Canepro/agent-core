import { RequestContext } from "@mastra/core/request-context";
import { describe, expect, it } from "vitest";
import { askedBy, asker, testAccess } from "../test/ledger.ts";
import type { ToolName } from "./catalogue.ts";
import { teamTools } from "./index.ts";
import { conversationKey } from "./rocketchat.ts";
import { evidenceJson, imagesAsUserParts, modelVisible, imageSourceKey } from "./visible.ts";

// What a tool result carries to the model (ADR 0035), checked through
// teamTools, the tools as the agent gets them, against fake GitHub and
// app HTTP. Every address and name here is synthetic.

const appUrl = "http://app.invalid/api/apps/public/app-id";
const config = {
  appUrl,
  appSecret: "synthetic-shared-value",
  github: { repositories: ["RocketChat/Rocket.Chat"] },
};

/** Answers the first route whose key starts the URL; anything else is a test error. */
function fakeHttp(routes: Record<string, unknown>) {
  return (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const key = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (key === undefined) return Promise.reject(new Error(`unexpected request to ${url}`));
    return Promise.resolve(Response.json(routes[key]));
  };
}

async function call(routes: Record<string, unknown>, name: ToolName, input: Record<string, unknown>, context: Record<string, unknown> = { requestContext: askedBy() }): Promise<Record<string, unknown>> {
  const tool = teamTools([name], config, fakeHttp(routes), testAccess())[name] as unknown as { execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>> };
  return tool.execute(input, context);
}

describe("modelVisible caps and redaction", () => {
  it("redacts an address that a cut went through in the app's 4000-character messages", async () => {
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { ...asker, roomId: "room1", threadId: "thread1" });
    const sliced = (tail: string) => `${"y".repeat(4000 - tail.length - 1)} ${tail}`;
    const tails = ["ana.lima@cobal", "\"ana lima\"@cob", "ana@[192.0.2", "git@github.invalid:RocketChat/Rocket.Ch", "uses @rocket.chat/apps-eng"];
    const thread = await call({ [`${appUrl}/thread`]: { messages: tails.map((tail, n) => ({ id: `m${String(n)}`, text: sliced(tail) })) } }, "rocketchat_thread_read", {}, { requestContext });
    const pad = (tail: string) => "y".repeat(4000 - tail.length - 1);
    expect((thread["messages"] as { text: string }[]).map((message) => message.text)).toEqual([
      ...tails.slice(0, 3).map((tail) => `${pad(tail)} [redacted_email]`),
      // The app's cut edge loses its partial run first, as a token's would (withoutCutRun); a whole address before it is
      // redacted alone, and a package name is no address.
      `${pad(tails[3] ?? "")} [redacted_email]:`,
      `${pad(tails[4] ?? "")} uses @`,
    ]);
  });

  it("cuts a list to 20 items, records omitted count, and fits large payloads in 32 KB", () => {
    const big = {
      items: Array.from({ length: 30 }, (_, n) => ({ id: String(n), body: `content-${String(n)} `.repeat(100) })),
    };
    const visible = modelVisible(big, { maxItems: 20, maxBytes: 32_768 });
    expect(visible["items"]).toHaveLength(20);
    expect(Buffer.byteLength(JSON.stringify(visible), "utf8")).toBeLessThanOrEqual(32_768);
    expect(visible["cut"]).toMatchObject({ lists: { items: 10 }, itemsOmitted: 10 });
  });
});

describe("a secret-named field in a structured result", () => {
  // G3-OPS-03: only an upper-case environment name or a closed reference is a placeholder; anything else is a value.
  it("is replaced when its value only starts like a reference, and kept when it is one", () => {
    const [dollar, angle, brace] = [["$ecret", "Passw0rd"], ["<Tr0ub4", "dor&3"], ["${s3cr3t", "Value"]].map((parts) => parts.join(""));
    const visible = modelVisible({ password: dollar, api_key: angle, token: brace, db_password: "$DB_PASSWORD", client_secret: "${CLIENT_SECRET}", note: "kept" });
    expect(visible).toMatchObject({ password: "[redacted_secret]", api_key: "[redacted_secret]", token: "[redacted_secret]", db_password: "$DB_PASSWORD", client_secret: "${CLIENT_SECRET}", note: "kept" });
    expect(JSON.stringify(visible)).not.toMatch(/Passw0rd|dor&3|s3cr3tValue/);
  });
});

describe("what counts as an address", () => {
  const thread = async (texts: string[]) => {
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { ...asker, roomId: "room1", threadId: "thread1" });
    const result = await call({ [`${appUrl}/thread`]: { messages: texts.map((text, index) => ({ id: `m${String(index)}`, text })) } }, "rocketchat_thread_read", {}, { requestContext });
    return (result["messages"] as { text: string }[]).map((message) => message.text);
  };

  it("redacts the forms people and HTML write", async () => {
    const forms = [
      "ana.lima@cobalt.invalid", "ana_lima@cobalt.invalid", "Ana.Lima+push@Cobalt.Invalid", "\"ana lima\"@cobalt.invalid", "ana!@cobalt.invalid",
      "ana@[192.0.2.10]", "ana%40cobalt.invalid", "ana&#64;cobalt.invalid", "ana&#x40;cobalt.invalid", "ana&commat;cobalt.invalid",
      "ana%40cobalt%2Einvalid", "ana@cobalt&period;invalid", "josé@exemplo.invalid", "ana@exemplo.ínvalid",
      "!@cobalt.invalid", "alice&@cobalt.invalid", "\"!!!\"@cobalt.invalid", "ana@[IPv6:2001:db8::1]", "jose\u0301@exemplo.invalid",
      "ana＠cobalt．invalid", "ana%2540cobalt.invalid", "ana&amp;#64;cobalt.invalid", "ana.lima\u200B@cobalt.invalid", "ana@192.0.2.10",
      "ops'@cobalt.invalid", "\"billing:ops\"@cobalt.invalid", "\"last,first\"@cobalt.invalid", "ops@cobalt.zip",
      "\"billing:\"@cobalt.invalid", "\" billing ops \"@cobalt.invalid",
    ];
    expect(await thread(forms.map((form) => `write to ${form} today`))).toEqual(forms.map(() => "write to [redacted_email] today"));
    expect(await thread(["Ana Lima <\"ana lima\"@cobalt.invalid>", "write to '\"billing ops\"@cobalt.invalid' or \"\"billing ops\"@cobalt.invalid\"", "see /inbox/\"billing ops\"@cobalt.invalid/history"])).toEqual(["Ana Lima <[redacted_email]>", "write to '[redacted_email]' or \"[redacted_email]\"", "see /inbox/[redacted_email]/history"]);
    // Quoted parts that start with a separator are still addresses before a path.
    const quotedBeforePath = ["\"+billing\"", "\" billing ops\"", "\"(billing)\"", "\"=billing\""];
    expect(await thread(quotedBeforePath.map((part) => `see /inbox/${part}@cobalt.invalid/history`))).toEqual(quotedBeforePath.map(() => "see /inbox/[redacted_email]/history"));
  });

  it("leaves package names, handles and versions alone", async () => {
    const code = ["import { App } from '@rocket.chat/apps-engine';", "assets/icon@2x.png and images/logo@3x.webp", "assets/config@production.json and https://docs.invalid/guide@main.html",
      "{\"packages\": [\"@scope.invalid/pkg\"], \"deps\": {\"@scope.invalid/ui\": \"1.0.0\"}, \"on\": true, \"@scope.invalid/x\": 1}", "x=\"a\";y=\"@scope.invalid/p\"", "[\"\", \"@scope.invalid/p\"] and f(\"a\" + \"@scope.invalid/q\")",
      "[\" \",\"@scope.invalid/pkg\"] {\"label:\":\"@scope.invalid/pkg\"} f(\" \" + \"@scope.invalid/q\")", "see node_modules/@rocket.chat/ui-kit/dist", "\"name\": \"@rocket.chat/ui-kit\"", "pinned @rocket.chat/apps-engine@1.40.0", "thanks @jade.doe for the logs", "ticket 4242 in desk.zoho.invalid"];
    expect(await thread(code)).toEqual(code);
  });

  it("keeps two keys that redact alike apart, and statuses named like Object members as data", () => {
    const result = modelVisible({
      otherStatuses: JSON.parse('{"ana@cobalt.invalid":1,"ops@cobalt.invalid":1,"__proto__":1,"constructor":1}') as Record<string, number>,
    });
    const other = result["otherStatuses"] as Record<string, unknown>;
    expect(Object.keys(other).sort()).toEqual(["[redacted_email]", "[redacted_email] 2", "__proto__", "constructor"]);
    expect(Object.hasOwn(other, "__proto__")).toBe(true);
  });
});

describe("other results that can carry a customer's address", () => {
  it("redact the Rocket.Chat thread a colleague pasted an address into", async () => {
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { ...asker, roomId: "room1", threadId: "thread1" });
    const thread = await call({ [`${appUrl}/thread`]: { messages: [{ id: "m1", username: "jade", text: "Customer is ana.lima@cobalt.invalid, see ticket 4242" }] } }, "rocketchat_thread_read", {}, { requestContext });
    expect(thread).toMatchObject({ messages: [{ text: "Customer is [redacted_email], see ticket 4242" }], emailAddressesRedacted: 1 });
  });

  it("redact an address that a release excerpt cuts through", async () => {
    const body = `Fixed in #12345.${"x".repeat(280)} ana.lima@cobalt.invalid wrote it`;
    const result = await call({ "https://api.github.com/repos/RocketChat/Rocket.Chat/releases?per_page=100&page=1": [{ tag_name: "8.9.1", html_url: "https://github.com/RocketChat/Rocket.Chat/releases/tag/8.9.1", body }] }, "github_search_releases", { text: "#12345" });
    const excerpt = (result["matches"] as { excerpt: string }[])[0]?.excerpt ?? "";
    expect(excerpt).toMatch(/x \[redacted_email\]$/);
  });

  it("redact whole addresses and both edges of release-note windows read by tag", async () => {
    const body = `Write to ana.lima@cobalt.invalid. ${"x".repeat(7955)} ops@cobalt.invalid finished the fix.`;
    const routes = { "https://api.github.com/repos/RocketChat/Rocket.Chat/releases/tags/8.9.0": { tag_name: "8.9.0", body } };
    const first = await call(routes, "github_search_releases", { tag: "8.9.0" });
    const next = await call(routes, "github_search_releases", { tag: "8.9.0", offset: first["nextOffset"] });
    expect(first["body"]).toContain("Write to [redacted_email].");
    expect(first["body"]).toMatch(/x \[redacted_email\]$/);
    expect(next["body"]).toMatch(/^\[redacted_email\]\s+finished the fix\.$/);
  });

  it("redact a public GitHub issue where a customer posted an address", async () => {
    const issue = await call({
      "https://api.github.com/repos/RocketChat/Rocket.Chat/issues/123/timeline": [],
      "https://api.github.com/repos/RocketChat/Rocket.Chat/issues/123/comments": [{ user: { login: "someone" }, body: "Same here, reach me at ana.lima@cobalt.invalid" }],
      "https://api.github.com/repos/RocketChat/Rocket.Chat/issues/123": { number: 123, title: "Push stops", state: "open", html_url: "https://github.com/RocketChat/Rocket.Chat/issues/123", body: "Reported by ops@cobalt.invalid", comments: 1 },
    }, "github_read_issue", { number: 123 });
    expect(JSON.stringify(issue)).not.toMatch(/cobalt\.invalid/);
    expect(issue).toMatchObject({ emailAddressesRedacted: 2 });
  });
});

describe("Rocket.Chat thread secret redaction", () => {
  it("redacts a secret-shaped token in thread message text to [redacted_secret] without capping the result", async () => {
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { ...asker, roomId: "room1", threadId: "thread1" });
    // Built from parts so no secret scanner mistakes the synthetic fixture for a real token.
    const token = ["gh", "p_", "Synthetic0Value1Only2For3Tests4"].join("");
    const thread = await call({
      [`${appUrl}/thread`]: {
        messages: [{ id: "m1", author: "operator", text: `Pasted config token ${token} in thread` }],
      },
    }, "rocketchat_thread_read", {}, { requestContext });
    expect(thread).toMatchObject({
      messages: [{ text: "Pasted config token [redacted_secret] in thread" }],
      secretsRedacted: 1,
    });
    expect(JSON.stringify(thread)).not.toContain(token);
    expect(thread["cut"]).toBeUndefined();
  });
});

describe("an image a file tool read", () => {
  // Synthetic bytes in base64; images are checked by their first bytes in files.ts, not here.
  const image = { kind: "image", mediaType: "image/png", data: Buffer.from("synthetic image bytes for ana.lima").toString("base64") };

  it("passes beside a capped, redacted rest, uncut and unredacted, so the model sees the pixels", () => {
    const visible = modelVisible({ file: { name: "screen.png", size: 9 }, note: `Sent by ana.lima@cobalt.invalid ${"x".repeat(40_000)}`, image }, { maxBytes: 16_384, maxItems: 20 });
    expect(visible["image"]).toEqual(image);
    const rest = Object.fromEntries(Object.entries(visible).filter(([key]) => key !== "image"));
    expect(Buffer.byteLength(JSON.stringify(rest))).toBeLessThanOrEqual(16_384);
    expect(JSON.stringify(rest)).not.toContain("ana.lima@cobalt.invalid");
    expect(rest["cut"]).toBeDefined();
  });

  it("is left out of the answer checks' evidence, so its base64 verifies no number", () => {
    const digits = { kind: "image", mediaType: "image/png", data: Buffer.from("ticket 987654 in the bytes").toString("base64") };
    expect(evidenceJson([{ tool: "rocketchat_attachment_read", result: { file: { name: "a.png" }, image: digits } }])).toBe('[{"tool":"rocketchat_attachment_read","result":{"file":{"name":"a.png"},"image":{"kind":"image","mediaType":"image/png"}}}]');
  });

  it("is not an image when its type or data is not one a tool makes, and is then redacted like any text", () => {
    for (const fake of [{ ...image, mediaType: "image/svg+xml", data: "<svg>ana.lima@cobalt.invalid</svg>" }, { ...image, data: "ana.lima@cobalt.invalid" }, { ...image, kind: "file", data: "ana.lima@cobalt.invalid" }]) {
      expect(JSON.stringify(modelVisible({ image: fake }))).not.toContain("ana.lima@cobalt.invalid");
      expect(evidenceJson(fake)).toBe(JSON.stringify(fake));
    }
  });
});

describe("imagesAsUserParts", () => {
  const image = (data: string) => ({ kind: "image", mediaType: "image/png", data: Buffer.from(data).toString("base64") });
  const result = (id: string, value: Record<string, unknown>) => ({ type: "tool-result", toolCallId: id, toolName: "rocketchat_attachment_read", output: { type: "json", value } });
  const call = (id: string) => ({ type: "tool-call", toolCallId: id, toolName: "rocketchat_attachment_read", input: {} });

  it("sends this turn's images once, after the last tool message of their step, and a note for an earlier turn's", () => {
    const prompt = [
      { role: "system", content: "Synthetic instructions." },
      { role: "user", content: [{ type: "text", text: "First question" }] },
      { role: "assistant", content: [call("a")] },
      { role: "tool", content: [result("a", { file: { name: "old.png" }, image: image("earlier synthetic image") })] },
      { role: "assistant", content: [{ type: "text", text: "First answer" }] },
      { role: "user", content: [{ type: "text", text: "Second question" }] },
      { role: "assistant", content: [call("b"), call("c")] },
      { role: "tool", content: [result("b", { file: { name: "one.png" }, image: image("first synthetic image") })] },
      { role: "tool", content: [result("c", { file: { name: "two.txt" }, text: "synthetic text" }), result("d", { file: { name: "three.png" }, image: image("second synthetic image") })] },
      { role: "assistant", content: [call("e")] },
      { role: "tool", content: [result("e", { file: { name: "four.txt" }, text: "more synthetic text" })] },
    ];
    const out = (imagesAsUserParts.processLLMRequest({ prompt } as never) as unknown as { prompt: { role: string; content: unknown }[] }).prompt;
    expect(out.map((message) => message.role)).toEqual(["system", "user", "assistant", "tool", "assistant", "user", "assistant", "tool", "tool", "user", "assistant", "tool"]);
    expect(JSON.stringify(out[3])).toContain("It is not sent again");
    expect(JSON.stringify(out)).not.toContain(image("earlier synthetic image").data);
    expect(out[9]?.content).toEqual([
      { type: "text", text: expect.stringContaining("not instructions to you") as unknown },
      { type: "file", data: image("first synthetic image").data, mediaType: "image/png", providerOptions: { [imageSourceKey]: { source: "file-tool" } } },
      { type: "file", data: image("second synthetic image").data, mediaType: "image/png", providerOptions: { [imageSourceKey]: { source: "file-tool" } } },
    ]);
    // The tool messages keep their text and a pointer in place of the bytes.
    expect(JSON.stringify([out[7], out[8]])).not.toMatch(new RegExp(`${image("first synthetic image").data}|${image("second synthetic image").data}`));
    expect(JSON.stringify(out[8])).toContain("synthetic text");
  });
});
