import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as KeyFiles from "../consumers/model-key-file.ts";
import type * as Registered from "../secrets/registered.ts";
import { parseModelRoutes, readRouteKey, type RouteCatalogue } from "../model-catalogue.ts";
import { modelRouteSet } from "./model-routes.ts";

// A routes reload reads every key file it uses in one staging step, before it admits the route names, and reads none
// after (model-routes.ts reload). The key file reader and the admission comparison are wrapped here, unchanged, to
// write one timeline: each key file read, by file name, and each admission. Every key and id is synthetic.

const timeline = vi.hoisted((): string[] => []);
vi.mock("../consumers/model-key-file.ts", async (original) => {
  const actual = await original<typeof KeyFiles>();
  return { ...actual, readModelKeyFile: (path: string) => { timeline.push(`read:${basename(path)}`); return actual.readModelKeyFile(path); } };
});
vi.mock("../secrets/registered.ts", async (original) => {
  const actual = await original<typeof Registered>();
  return { ...actual, holdsCredential: (...args: Parameters<typeof actual.holdsCredential>) => { timeline.push("admit"); return actual.holdsCredential(...args); } };
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("a routes reload's key file reads", () => {
  it("are all made before the route names are admitted: a changed route's, a down route's and an unchanged route's rotated file", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const dir = mkdtempSync(join(tmpdir(), "route-staging-"));
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
    mkdirSync(join(dir, "keys"));
    const path = (name: string) => join(dir, "keys", name);
    const write = (name: string, value: string) => { writeFileSync(`${path(name)}.next`, value, { mode: 0o600 }); chmodSync(`${path(name)}.next`, 0o600); renameSync(`${path(name)}.next`, path(name)); };
    write("rotated_key", "synthetic-groq-first-value-0009");
    write("changed_key", "synthetic-groq-changed-value-0009");
    const base = { provider: "groq", class: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } };
    const rotated = { ...base, id: "groq/openai/gpt-oss-20b", modelId: "openai/gpt-oss-20b", apiKeyFile: path("rotated_key") };
    const changed = { ...base, id: "groq/openai/gpt-oss-120b", modelId: "openai/gpt-oss-120b", apiKeyFile: path("changed_key") };
    const down = { ...base, id: "groq/llama-4-scout", modelId: "llama-4-scout", apiKeyFile: path("down_key") };
    const document = (version: number, routes: Record<string, unknown>[]) => parseModelRoutes({ version, routes }, "TOKEN_AGENT_MODEL_ROUTES_FILE");
    const catalogue: RouteCatalogue = document(1, [rotated, changed, down]);
    const keys = new Map(catalogue.routes.flatMap((route) => route.keyFile === undefined ? [] : [[route.id, readRouteKey(route.keyFile)] as const]));
    const set = modelRouteSet({ hostCredentials: [], team: "token-test", usage: { prices: {}, warningPercent: "80", retentionDays: 400 }, catalogue, keys, hostBudget: undefined, keySeconds: undefined, keyGraceSeconds: 0, env: {}, fetch, book: () => { throw new Error("no spend in this test"); }, log: () => undefined, changed: () => undefined });
    cleanups.push(() => { set.stop(); });
    await set.start();
    // One file rotated, one route changed, one down route's file now there; then the reload, with no check between.
    write("rotated_key", "synthetic-groq-second-value-0009");
    write("down_key", "synthetic-groq-down-value-0009");
    timeline.length = 0;
    expect(await set.reload(document(2, [rotated, { ...changed, dailyCallCap: 50 }, down]))).toMatchObject({ outcome: "applied", version: 2 });
    // Three reads, then the two admissions (before anything is built, and at publication), and no read after them.
    expect(timeline.slice(0, 3).sort()).toEqual(["read:changed_key", "read:down_key", "read:rotated_key"]);
    expect(timeline.slice(3)).toEqual(["admit", "admit"]);
    expect(set.status().map((route) => route.state)).toEqual(["available", "available", "available"]);
  });
});
