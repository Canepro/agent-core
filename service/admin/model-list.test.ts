import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, expect, it } from "vitest";
import { seal } from "../secrets/types.ts";
import { modelLists } from "./model-list.ts";
import type { ProviderEntry } from "./providers.ts";

// A provider's own model list read with its stored key (ADR 0079, "the administrator chooses the models", section 2),
// against a local fake provider over HTTP: what the administrator is shown, and where the key may go.

const key = "synthetic-provider-key-0001";
let reply: (path: string) => { status: number; body?: string; location?: string } = () => ({ status: 404 });
const seen: { path: string; headers: IncomingHttpHeaders }[] = [];
const server = createServer((request, response) => {
  seen.push({ path: request.url ?? "", headers: request.headers });
  const answer = reply(request.url ?? "");
  response.writeHead(answer.status, { "content-type": "application/json", ...(answer.location === undefined ? {} : { location: answer.location }) });
  response.end(answer.body);
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
afterAll(() => new Promise<void>((done) => { server.close(() => { done(); }); }));

const logs: Record<string, unknown>[] = [];
const lists = modelLists({
  bases: { groq: `${origin}/openai/v1`, anthropic: `${origin}/v1` }, log: (line) => { logs.push(line); },
  key: () => Promise.resolve({ state: "set", key: seal(key), version: "v1" }),
});
const entry = (id: string, provider: string): ProviderEntry => ({ id, provider, dataPolicy: { class: "provider-attested" } });

it("lists every model the key can reach, labelled from the provider's own fields before Mastra's, hiding none", async () => {
  reply = () => ({ status: 200, body: JSON.stringify({ data: [
    // Mastra dates this model 2024-12-06 and calls it deprecated; the provider's own date and `active` win.
    { id: "llama-3.3-70b-versatile", created: 1767225600, active: false, output_modalities: ["text"], context_window: 131072, pricing: { input: "0.00000059", output: "0.00000079" } },
    { id: "speech-large-v9", output_modalities: ["audio"] },
    { id: "brand-new-model" },
    { id: "bad id!" },
  ] }) });
  const answer = await lists.read(entry("groq-main", "groq"), false);
  if (!answer.ok || !answer.listed) throw new Error("not listed");
  const [chat, speech, unknown, bad] = answer.models;
  expect(answer.models).toHaveLength(4);
  expect(chat).toMatchObject({ routable: true, described: true, kind: { value: "chat", source: "provider" }, window: 131072,
    released: { value: "2026-01-01", source: "provider" }, retires: { value: "inactive", source: "provider", passed: true },
    price: { value: { input: "0.59", output: "0.79" }, source: "provider" } });
  expect(speech).toMatchObject({ kind: { value: "not-chat", source: "provider" }, described: false });
  expect(unknown).toMatchObject({ kind: { value: "not-stated" }, described: false, routable: true });
  expect(bad).toMatchObject({ id: "bad id!", routable: false });
});

it("sends the key only in its header, follows no redirect, and caps size, count and cursor across every page", async () => {
  const read = async (provider: string, pages: (path: string) => { status: number; body?: string; location?: string }) => {
    reply = pages;
    seen.length = 0;
    return lists.read(entry(`p${String(logs.length)}`, provider), true);
  };
  const models = (count: number, from = 0, pad = 0) => Array.from({ length: count }, (_, i) => ({ id: `m${String(from + i)}`, display_name: "x".repeat(pad) }));
  const anthropicPage = (data: unknown[], more: boolean, last = "m0") => JSON.stringify({ data, has_more: more, last_id: last });

  const listed = await read("groq", () => ({ status: 200, body: JSON.stringify({ data: models(2) }) }));
  expect(seen[0]?.headers.authorization).toBe(`Bearer ${key}`);
  expect(await read("groq", () => ({ status: 401 }))).toEqual({ ok: false, status: 502, code: "provider-key-refused" });
  expect(await read("groq", () => ({ status: 302, location: `${origin}/elsewhere` }))).toMatchObject({ code: "provider-list-unavailable" });
  expect(seen.map((one) => one.path)).toEqual(["/openai/v1/models"]);
  expect(await read("groq", () => ({ status: 200, body: JSON.stringify({ data: models(1, 0, 4_300_000) }) }))).toMatchObject({ code: "provider-list-unavailable" });
  // Anthropic pages: each one alone within 4 MiB and 2,000 models, refused once they pass either together.
  expect(await read("anthropic", (path) => ({ status: 200, body: anthropicPage(models(1, 0, 2_500_000), !path.includes("after_id"), "m0") }))).toMatchObject({ code: "provider-list-unavailable" });
  // The header follows the address (consumers/model.ts keyHeaders): this fake is not Anthropic's own, so a bearer token.
  expect(seen.map((one) => [one.path, one.headers.authorization])).toEqual([["/v1/models?limit=1000", `Bearer ${key}`], ["/v1/models?limit=1000&after_id=m0", `Bearer ${key}`]]);
  expect(await read("anthropic", (path) => ({ status: 200, body: path.includes("after_id") ? anthropicPage(models(1100, 1100), false) : anthropicPage(models(1100), true, "m1099") }))).toMatchObject({ code: "provider-list-unavailable" });
  expect(seen).toHaveLength(2);
  expect(await read("anthropic", () => ({ status: 200, body: anthropicPage(models(1), true, "../key?") }))).toMatchObject({ code: "provider-list-unavailable" });
  expect(seen).toHaveLength(1);

  expect(JSON.stringify([listed, logs])).not.toContain(key);
  const documented = readFileSync(new URL("../../docs/log-fields.md", import.meta.url), "utf8");
  for (const line of logs) {
    expect(line["event"]).toBe("admin-provider-list-read");
    expect(documented).toContain(`\`${String(line["statusClass"] ?? line["outcome"])}\``);
  }
});

it("ends the whole read after ten seconds, however slowly each page or body arrives", async () => {
  // Each page answers at once, then sends its body a few bytes at a time over three seconds; five pages need fifteen.
  let pages = 0;
  const slow = createServer((_, response) => {
    pages += 1;
    const body = Buffer.from(JSON.stringify({ data: [{ id: `m${String(pages)}` }], has_more: pages < 5, last_id: `m${String(pages)}` }));
    response.writeHead(200, { "content-type": "application/json" });
    let sentBytes = 0;
    const step = Math.ceil(body.length / 10);
    const timer = setInterval(() => {
      response.write(body.subarray(sentBytes, sentBytes + step));
      sentBytes += step;
      if (sentBytes >= body.length) { clearInterval(timer); response.end(); }
    }, 300);
    response.on("close", () => { clearInterval(timer); });
  });
  await new Promise<void>((done) => slow.listen(0, "127.0.0.1", done));
  const lines: Record<string, unknown>[] = [];
  const slowLists = modelLists({
    bases: { anthropic: `http://127.0.0.1:${String((slow.address() as AddressInfo).port)}/v1` }, log: (line) => { lines.push(line); },
    key: () => Promise.resolve({ state: "set", key: seal(key), version: "v1" }),
  });
  const started = Date.now();
  const answer = await slowLists.read(entry("slow", "anthropic"), false);
  const took = Date.now() - started;
  await new Promise<void>((done) => { slow.closeAllConnections(); slow.close(() => { done(); }); });
  expect([answer, lines.map((line) => line["statusClass"]), pages]).toEqual([{ ok: false, status: 502, code: "provider-list-unavailable" }, ["timeout"], 4]);
  expect(took).toBeGreaterThanOrEqual(9_500);
  expect(took).toBeLessThan(11_500);
}, 30_000);
