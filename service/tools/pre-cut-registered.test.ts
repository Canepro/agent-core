import { beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { definitionDigest, type Definition } from "../connections/listing.ts";
import { releaseConnectionResult, type ReleaseChecks } from "../connections/tool.ts";
import { publishInstallation } from "../secrets/registered.ts";
import { askedBy, testAccess } from "../test/ledger.ts";
import { tokenScopedRead } from "../token-agent/scoped-read.ts";
import type { RcMessage, RocketChatTransport } from "../token-agent/transport.ts";
import { fileBudgetKey, newFileBudget, textWindow } from "./files.ts";
import { teamTools } from "./index.ts";

// The registered-value check of the pre-cut boundary (source-text.ts, I-g3-3):
// one of the engine's own values, placed so a cut would keep only a fragment
// that no whole-value matcher recognises, withholds the whole result. Its own
// file, because a published value stays in the process's matcher. The value is
// built at run time and is no secret shape, so only the registered check can
// catch it.

const value = ["regval", "0synthetic", "fixturevalue", "notasecret42"].join("");
// A second value written with a precomposed letter: a source may hold it decomposed, which NFC composes again.
const composed = ["regval", "1synth", "\u00e9", "tiquefixture", "notasecret42"].join("");
beforeAll(() => { publishInstallation([{ source: "agent:fixture", values: [value, composed] }], true); });

type Execute = (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>>;
const appUrl = "http://app.invalid/api/apps/public/app-id";
const config = loadConfig({
  AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: appUrl, AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
});
const filler = (length: number) => "INFO synthetic line\n".repeat(Math.ceil(length / 20)).slice(0, length);

describe("T-g3-14: a registered value a cut would split is withheld whole", () => {
  it("withholds a text file whose first window would keep only the value's first 10 characters", async () => {
    const whole = Buffer.from(`${filler(textWindow - 11)} ${value}\n${filler(4000)}`);
    const root: RcMessage = {
      _id: "thread1", rid: "room1", msg: "log attached", ts: 1, u: { _id: "u-1", username: "asker.one" }, mentions: [],
      files: [{ _id: "f1", name: "app.log", type: "text/plain", size: whole.byteLength }], links: { f1: "/file-upload/f1/app.log" },
    };
    const transport: Partial<RocketChatTransport> = {
      withSignal: () => transport as RocketChatTransport,
      getMessage: (id: string) => Promise.resolve(id === "thread1" ? root : undefined),
      download: () => Promise.resolve(whole),
    };
    const scopedRead = tokenScopedRead({ transport: transport as RocketChatTransport, botId: "bot-1", allowed: () => Promise.resolve(undefined), agent: () => { throw new Error("no room reads here"); }, onTokenRefused: () => undefined });
    const tool = teamTools(["rocketchat_attachment_read"], config, () => Promise.reject(new Error("not called")), { ...testAccess(), scopedRead })["rocketchat_attachment_read"] as unknown as { execute: Execute };
    const result = await tool.execute({ messageId: "thread1", fileId: "f1", offset: 0 }, { requestContext: askedBy({ roomId: "room1", threadId: "thread1" }, { [fileBudgetKey]: newFileBudget() }) });
    expect(result).toEqual({ error: "content-withheld" });
    expect(JSON.stringify(result)).not.toContain(value.slice(0, 10));
  });

  it("withholds a GitHub issue whose body clip would keep only the value's first 10 characters", async () => {
    const api = "https://api.github.com/repos/RocketChat/Rocket.Chat";
    const routes: Record<string, unknown> = {
      [`${api}/issues/9/timeline`]: [],
      [`${api}/issues/9`]: { number: 9, title: "Synthetic", state: "open", comments: 0, body: `${"b".repeat(7989)} ${value} after` },
    };
    const fetchImpl = (input: string | URL | Request): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      const key = Object.keys(routes).filter((prefix) => url.startsWith(prefix)).sort((a, b) => b.length - a.length)[0];
      return key === undefined ? Promise.reject(new Error(`unexpected request to ${url}`)) : Promise.resolve(Response.json(routes[key]));
    };
    const tool = teamTools(["github_read_issue"], { ...config, github: { repositories: ["RocketChat/Rocket.Chat"] } }, fetchImpl, testAccess())["github_read_issue"] as unknown as { execute: Execute };
    const result = await tool.execute({ number: 9, comments: 0 }, { requestContext: askedBy() });
    expect(result).toEqual({ error: "content-withheld" });
  });

  it("withholds a connector result holding the value as connection-result-withheld", async () => {
    const definition: Definition = { name: "query", description: "Synthetic", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {} } };
    const ref = { incarnation: "first", name: definition.name, digest: definitionDigest(definition), modelDescription: "Query synthetic logs", arguments: {}, result: { mode: "text" as const } };
    // The fixture's own scan passes, so the withholding comes from the pre-cut boundary.
    const checks: ReleaseChecks = { current() { /* Inert grant. */ }, scanDecoded() { /* Inert scan. */ }, writeRead: () => Promise.resolve() };
    await expect(releaseConnectionResult({ destination: "logs" }, ref, "first", definition, { content: [{ type: "text", text: `line with ${value} in it` }] }, checks)).rejects.toThrow("connection-result-withheld");
  });

  // The source as received and the source as the shape rules read it are both checked: an invisible character inside
  // a value, or another Unicode form of it, cannot carry its pieces past a cut.
  it("withholds an issue whose value is split by U+200B across the body clip, and a file whose value is decomposed across its first window", async () => {
    const split = `${value.slice(0, 10)}\u200b${value.slice(10)}`;
    expect(await issueWithBody(`${"b".repeat(7989)} ${split} after`)).toEqual({ error: "content-withheld" });
    const decomposed = composed.normalize("NFD");
    expect(decomposed).not.toBe(composed);
    expect(await attachmentWith(`${filler(textWindow - 11)} ${decomposed}\n${filler(4000)}`)).toEqual({ error: "content-withheld" });
    const zeroWidth = `${value.slice(0, 12)}\u200b${value.slice(12)}`;
    expect(await attachmentWith(`${filler(textWindow - 13)} ${zeroWidth}\n${filler(4000)}`)).toEqual({ error: "content-withheld" });
  });

  it("withholds a docs index holding the value before it is ranked, and a docs page holding it in an image before images are dropped", async () => {
    const index = `# Synthetic docs\n- [Config page](https://docs.rocket.chat/docs/config.md): Value ${value} here.\n`;
    const search = teamTools(["docs_search"], config, routed({ "https://docs.rocket.chat/llms.txt": index }), testAccess())["docs_search"] as unknown as { execute: Execute };
    expect(await search.execute({ query: "config", sources: ["docs"] }, { requestContext: askedBy() })).toEqual({ docs: { error: "content-withheld" } });
    const page = `# Page\n![diagram](https://docs.rocket.chat/images/a.png?ref=${value})\nText.\n`;
    const read = teamTools(["docs_read"], config, routed({ "https://docs.rocket.chat/docs/page.md": page }), testAccess())["docs_read"] as unknown as { execute: Execute };
    expect(await read.execute({ url: "https://docs.rocket.chat/docs/page" }, { requestContext: askedBy() })).toEqual({ error: "content-withheld" });
  });
});

/** Answers the longest route that starts the URL: a string as text, anything else as JSON. */
function routed(routes: Record<string, unknown>) {
  return (input: string | URL | Request): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const key = Object.keys(routes).filter((prefix) => url.startsWith(prefix)).sort((a, b) => b.length - a.length)[0];
    if (key === undefined) return Promise.reject(new Error(`unexpected request to ${url}`));
    const body = routes[key];
    return Promise.resolve(typeof body === "string" ? new Response(body) : Response.json(body));
  };
}

/** github_read_issue's result for an issue with this body and no comments. */
async function issueWithBody(body: string): Promise<Record<string, unknown>> {
  const api = "https://api.github.com/repos/RocketChat/Rocket.Chat";
  const routes = { [`${api}/issues/9/timeline`]: [], [`${api}/issues/9`]: { number: 9, title: "Synthetic", state: "open", comments: 0, body } };
  const tool = teamTools(["github_read_issue"], { ...config, github: { repositories: ["RocketChat/Rocket.Chat"] } }, routed(routes), testAccess())["github_read_issue"] as unknown as { execute: Execute };
  return tool.execute({ number: 9, comments: 0 }, { requestContext: askedBy() });
}

/** rocketchat_attachment_read's first window of a text file holding this text. */
async function attachmentWith(text: string): Promise<Record<string, unknown>> {
  const whole = Buffer.from(text);
  const root: RcMessage = {
    _id: "thread1", rid: "room1", msg: "log attached", ts: 1, u: { _id: "u-1", username: "asker.one" }, mentions: [],
    files: [{ _id: "f1", name: "app.log", type: "text/plain", size: whole.byteLength }], links: { f1: "/file-upload/f1/app.log" },
  };
  const transport: Partial<RocketChatTransport> = {
    withSignal: () => transport as RocketChatTransport,
    getMessage: (id: string) => Promise.resolve(id === "thread1" ? root : undefined),
    download: () => Promise.resolve(whole),
  };
  const scopedRead = tokenScopedRead({ transport: transport as RocketChatTransport, botId: "bot-1", allowed: () => Promise.resolve(undefined), agent: () => { throw new Error("no room reads here"); }, onTokenRefused: () => undefined });
  const tool = teamTools(["rocketchat_attachment_read"], config, () => Promise.reject(new Error("not called")), { ...testAccess(), scopedRead })["rocketchat_attachment_read"] as unknown as { execute: Execute };
  return tool.execute({ messageId: "thread1", fileId: "f1", offset: 0 }, { requestContext: askedBy({ roomId: "room1", threadId: "thread1" }, { [fileBudgetKey]: newFileBudget() }) });
}
