// The model consumer's send path: the key reaches the configured receiver from every model the engine builds.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { loadConfig, modelConfig } from "../config.ts";
import { dispatches, dispatchModel } from "../model-route.ts";
import type { UsageRecorder } from "../usage.ts";
import { configuredModel, routerModel } from "./model.ts";

const prompt = { prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "synthetic" }] }] };
const usage: UsageRecorder = { record: () => undefined, flush: () => Promise.resolve(), snapshot: read => read() };
interface Sending { doGenerate(options: typeof prompt): Promise<unknown> }

async function receiver() {
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.push(request.headers.authorization);
      response.writeHead(400).end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => { done(); }));
  };
  return { url: "http://127.0.0.1:" + String(address.port) + "/v1", seen, close };
}
function settings(url: string, key: string) {
  return loadConfig({
    AGENT_CORE_DATABASE_URL: "postgres://fixture",
    AGENT_CORE_OPENROUTER_API_KEY: key,
    AGENT_CORE_ROCKETCHAT_APP_URL: "https://fixture.invalid",
    AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic",
    AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100", AGENT_CORE_MODEL_URL: url,
  });
}

it("sends the key from every model the engine builds", async () => {
  const stand = await receiver();
  const key = "synthetic-" + randomUUID();
  try {
    const config = settings(stand.url, key);
    const answer = dispatches(config, "fixture").answer;
    const models: Sending[] = [
      configuredModel(modelConfig(config)) as unknown as Sending,
      dispatchModel(answer, usage) as unknown as Sending,
    ];
    for (const model of models) await expect(model.doGenerate(prompt)).rejects.toThrow();
    expect(stand.seen).toEqual(["Bearer " + key, "Bearer " + key]);
  } finally {
    await stand.close();
  }
});

// Mastra sends a string body; a shim turns the call into a Request input or a Blob body on the way into the
// installed transport, which keeps the caller's body and still sends the key.
it("sends a Request input or a Blob body with the key", async () => {
  const stand = await receiver();
  const key = "synthetic-" + randomUUID();
  const rewrites: Record<string, (input: Parameters<typeof fetch>[0], init?: RequestInit) => Parameters<typeof fetch>> = {
    request: (input, init) => [new Request(input, init)],
    blob: (input, init) => [input, { ...init, body: new Blob([typeof init?.body === "string" ? init.body : ""]) }],
  };
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  try {
    const model = () => routerModel(modelConfig(settings(stand.url, key))) as unknown as Sending;
    // The first send installs the transport; it is the function the shim calls.
    await expect(model().doGenerate(prompt)).rejects.toThrow();
    const transport = globalThis.fetch;
    for (const [name, rewrite] of Object.entries(rewrites)) {
      stand.seen.length = 0;
      const shim: typeof fetch = (input, init) => transport(...rewrite(input, init));
      Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => shim, set: () => undefined });
      await expect(model().doGenerate(prompt)).rejects.toThrow();
      if (descriptor) Object.defineProperty(globalThis, "fetch", descriptor);
      expect(stand.seen, name).toEqual(["Bearer " + key]);
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "fetch", descriptor);
    await stand.close();
  }
});
