import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { inspect } from "node:util";
import { routerModel } from "./consumers/model.ts";
import { join } from "node:path";
import { InMemoryStore } from "@mastra/core/storage";
import { describe, expect, it } from "vitest";
import { createAgent } from "./agent.ts";
import { loadConfig, modelConfig, modelProviderOptions, promptCacheKey } from "./config.ts";
import { loadSkills, readPin } from "./skills.ts";
import { loadTeam, teamsDir } from "./team.ts";

// The model route and every connection's keys come only from the
// environment, and a missing key is named without printing any value.

const base = {
  AGENT_CORE_DATABASE_HOST: "db.invalid",
  AGENT_CORE_DATABASE_USER: "agent",
  AGENT_CORE_DATABASE_PASSWORD: "synthetic:p@ss/word#1",
  AGENT_CORE_DATABASE_NAME: "agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id",
  AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
};

async function resolvedModel(env: Record<string, string>) {
  const config = loadConfig(env);
  const skillsDir = join(import.meta.dirname, "test", "skills");
  const { workspace } = await loadSkills(skillsDir, readPin(skillsDir).skills);
  const agent = createAgent({ team: loadTeam(teamsDir, "default-seat"), model: modelConfig(config), storage: new InMemoryStore(), workspace, tools: {}, maxSteps: 5 });
  return agent.getModel();
}

describe("configuration", () => {
  it("gives the agent the model id and provider route from the environment", async () => {
    const model = await resolvedModel({ ...base, AGENT_CORE_MODEL: "openai/gpt-6-luna-pro" });
    expect(model.modelId).toBe("openai/gpt-6-luna-pro");
    expect(model.provider).toContain("openrouter");
  });

  it("defaults to openai/gpt-6-luna on OpenRouter beside the OpenRouter-named key", async () => {
    expect(modelConfig(loadConfig(base))).toMatchObject({ id: "openrouter/openai/gpt-6-luna", apiKey: "engine-managed" });
  });

  it("uses AGENT_CORE_MODEL_API_KEY for another provider route", () => {
    const unmetered = { AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" };
    expect(() => loadConfig({ ...base, ...unmetered, AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested" })).toThrow("AGENT_CORE_MODEL_API_KEY is required");
    const config = loadConfig({ ...base, ...unmetered, AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested" });
    expect(modelConfig(config)).toMatchObject({ id: "groq/openai/gpt-oss-20b", apiKey: "engine-managed" });
  });

  it("refuses a model key whose route does not state its provider and model, so the key never defaults to OpenRouter", () => {
    const stated = { AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b" };
    // Only the generic key: the OpenRouter-named key in base keeps the OpenRouter default.
    const keyed = (extra: Record<string, string>, ...without: string[]): Record<string, string> =>
      Object.fromEntries(Object.entries({ ...base, ...extra }).filter(([name]) => name !== "AGENT_CORE_OPENROUTER_API_KEY" && !without.includes(name)));
    const keys: Record<string, string>[] = [{ AGENT_CORE_MODEL_API_KEY: "synthetic-other-value" }, { AGENT_CORE_MODEL_API_KEY_FILE: "/run/secrets/model_api_key" }];
    for (const key of keys) {
      for (const missing of [["AGENT_CORE_MODEL_PROVIDER"], ["AGENT_CORE_MODEL"], ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"]]) {
        expect(() => loadConfig(keyed({ ...stated, ...key }, ...missing)), missing.join(" ")).toThrow(expect.objectContaining({ message: expect.stringMatching(/^model-provider-required: /) as unknown, settings: missing }));
      }
    }
    // The neighbour: the same key with both stated boots on that provider.
    const groq = keyed({ ...stated, AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" });
    expect(loadConfig(groq).model).toMatchObject({ provider: "groq", id: "openai/gpt-oss-20b" });
  });

  it("refuses a provider whose address is not fixed in code unless AGENT_CORE_MODEL_URL names one (P3-1)", () => {
    // Without a URL, Mastra's gateway would take the address from <PROVIDER>_BASE_URL at call time: refused at start.
    const other = { ...base, AGENT_CORE_MODEL_PROVIDER: "mistral", AGENT_CORE_MODEL: "mistral-small", AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" };
    expect(() => loadConfig({ ...other, MISTRAL_BASE_URL: "https://ambient.example.invalid/v1" })).toThrow("AGENT_CORE_MODEL_URL is required for AGENT_CORE_MODEL_PROVIDER other than openrouter, openai, groq, anthropic");
    expect(loadConfig({ ...other, AGENT_CORE_MODEL_URL: "https://models.example.invalid/v1" }).model).toMatchObject({ provider: "mistral", url: "https://models.example.invalid/v1" });
  });

  it("boots an anthropic route on Anthropic's own address with no URL, and refuses an ANTHROPIC_BASE_URL that would send elsewhere", () => {
    const anthropic = { ...base, AGENT_CORE_MODEL_PROVIDER: "anthropic", AGENT_CORE_MODEL: "claude-haiku-5-5", AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" };
    const model = loadConfig(anthropic).model;
    expect(model).toMatchObject({ provider: "anthropic", id: "claude-haiku-5-5", dataPolicy: { class: "provider-attested" } });
    expect(model).not.toHaveProperty("url");
    expect(() => loadConfig({ ...anthropic, ANTHROPIC_BASE_URL: "https://ambient.example.invalid/v1" })).toThrow("ANTHROPIC_BASE_URL must be unset, or exactly the address the anthropic route sends to");
  });

  it("refuses a route whose address is another known provider's own origin, so a key never goes to a provider the route does not name", () => {
    const declared = { AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" };
    const route = (provider: string, where: Record<string, string>) => ({ ...base, ...declared, AGENT_CORE_MODEL_PROVIDER: provider, AGENT_CORE_MODEL: "fixture-model", AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", ...where });
    const cases: [string, Record<string, string>, string[]][] = [
      ["openai", { AGENT_CORE_MODEL_URL: "https://openrouter.ai/api/v1" }, ["AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_PROVIDER"]],
      ["anthropic", { AGENT_CORE_MODEL_URL: "https://api.openai.com/v1" }, ["AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_PROVIDER"]],
      ["openrouter", { AGENT_CORE_MODEL_URL: "https://api.groq.com/openai/v1" }, ["AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_PROVIDER"]],
      // OpenRouter's ambient address is where an OpenRouter route without its own URL sends.
      ["openrouter", { OPENROUTER_BASE_URL: "https://api.openai.com/v1" }, ["OPENROUTER_BASE_URL", "AGENT_CORE_MODEL_PROVIDER"]],
    ];
    for (const [provider, where, settings] of cases) {
      expect(() => loadConfig(route(provider, where)), `${provider} ${JSON.stringify(where)}`).toThrow(expect.objectContaining({ message: expect.stringMatching(/^model-url-provider-mismatch: /) as unknown, settings }));
    }
    // The neighbour: a provider at its own fixed origin, path and all, boots.
    expect(loadConfig(route("groq", { AGENT_CORE_MODEL_URL: "https://api.groq.com/openai/v1" })).model).toMatchObject({ provider: "groq", url: "https://api.groq.com/openai/v1" });
  });

  it("reads a host with a trailing dot as the same origin, so openrouter.ai. is still another provider's address", () => {
    const declared = { AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" };
    const route = (provider: string, url: string) => ({ ...base, ...declared, AGENT_CORE_MODEL_PROVIDER: provider, AGENT_CORE_MODEL: "fixture-model", AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", AGENT_CORE_MODEL_URL: url });
    const cases: [string, string][] = [["openai", "https://openrouter.ai./api/v1"], ["groq", "https://api.openai.com.:443/v1"], ["openrouter", "https://API.GROQ.COM./openai/v1"]];
    for (const [provider, url] of cases) {
      expect(() => loadConfig(route(provider, url)), url).toThrow(/^model-url-provider-mismatch: /);
    }
    // The neighbour: a provider at its own origin written with the dot is still its own.
    expect(loadConfig(route("groq", "https://api.groq.com./openai/v1")).model).toMatchObject({ provider: "groq" });
  });

  it("keeps the key out of Mastra's route and sends the exact configured bytes to the provider", async () => {
    const value = randomUUID();
    const seen: string[] = [];
    const stand = createServer((request, response) => {
      seen.push(request.headers.authorization ?? "");
      request.resume();
      response.writeHead(401).end();
    });
    stand.listen(0, "127.0.0.1");
    try {
      await once(stand, "listening");
      const address = stand.address();
      if (!address || typeof address === "string") throw new Error("no stand-in port");
      const config = loadConfig({ ...base, AGENT_CORE_OPENROUTER_API_KEY: value, AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100", AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna", AGENT_CORE_MODEL_URL: `http://127.0.0.1:${String(address.port)}/v1` });
      const route = modelConfig(config);
      const model = routerModel(route);
      expect(inspect([config.model, route, model], { depth: 8, showHidden: true }).includes(value)).toBe(false);
      expect(JSON.stringify(route).includes(value)).toBe(false);
      await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "check" }] }] }).catch(() => undefined);
      expect(seen.length).toBe(1);
      expect(Buffer.from(seen[0] ?? "").equals(Buffer.from("Bearer " + value))).toBe(true);
    } finally {
      stand.closeAllConnections();
      await new Promise<void>((resolve) => { stand.close(() => { resolve(); }); });
    }
  });

  it("keeps the OpenRouter data policy on unless a setting turns it off, and keeps each provider to its own policy settings", () => {
    expect(loadConfig(base).model.dataPolicy).toEqual({ dataCollection: "deny", zdr: true });
    expect(loadConfig({ ...base, AGENT_CORE_OPENROUTER_ZDR: "false", AGENT_CORE_OPENROUTER_DATA_COLLECTION: "allow" }).model.dataPolicy).toEqual({ dataCollection: "allow", zdr: false });
    // Anything but the explicit off value is refused, not read as off.
    expect(() => loadConfig({ ...base, AGENT_CORE_OPENROUTER_ZDR: "no" })).toThrow("AGENT_CORE_OPENROUTER_ZDR must be true or false");
    expect(() => loadConfig({ ...base, AGENT_CORE_OPENROUTER_DATA_COLLECTION: "off" })).toThrow("AGENT_CORE_OPENROUTER_DATA_COLLECTION must be deny or allow");
    const other = { ...base, AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_API_KEY: "synthetic-other-value", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "100" };
    expect(() => loadConfig({ ...other, AGENT_CORE_OPENROUTER_ZDR: "true" })).toThrow("apply only to AGENT_CORE_MODEL_PROVIDER openrouter");
    expect(loadConfig(other).model.dataPolicy).toEqual({ class: "provider-attested" });
    // ADR 0067: an unknown class is refused like a missing one, and OpenRouter keeps its own two settings.
    expect(() => loadConfig({ ...other, AGENT_CORE_MODEL_DATA_POLICY: "cobalt-harbor" })).toThrow("AGENT_CORE_MODEL_DATA_POLICY must be operator-local or provider-attested when AGENT_CORE_MODEL_PROVIDER is not openrouter");
    expect(() => loadConfig({ ...base, AGENT_CORE_MODEL_DATA_POLICY: "provider-attested" })).toThrow("AGENT_CORE_MODEL_DATA_POLICY applies only to a provider other than openrouter");
  });

  it("names a missing key without printing any configured value", () => {
    for (const name of Object.keys(base)) {
      const env = Object.fromEntries(Object.entries(base).filter(([key]) => key !== name));
      let message = "";
      try { loadConfig(env); } catch (error) { message = error instanceof Error ? error.message : String(error); }
      expect(message).toBe(`${name} is required`);
    }
    let partial = "";
    try { loadConfig({ ...base, AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net", AGENT_CORE_JIRA_EMAIL: "synthetic@jira.invalid" }); } catch (error) { partial = error instanceof Error ? error.message : String(error); }
    expect(partial).toContain("AGENT_CORE_JIRA_API_TOKEN");
    expect(partial).not.toContain("synthetic@jira.invalid");
  });

  it("waits 2, 5 and 10 s before retrying a busy provider unless AGENT_CORE_MODEL_RETRY_WAITS_SECONDS says otherwise", () => {
    expect(loadConfig(base).modelRetryWaitsMs).toEqual([2000, 5000, 10000]);
    expect(loadConfig({ ...base, AGENT_CORE_MODEL_RETRY_WAITS_SECONDS: "0.5, 1,30" }).modelRetryWaitsMs).toEqual([500, 1000, 30000]);
    expect(loadConfig({ ...base, AGENT_CORE_MODEL_RETRY_WAITS_SECONDS: "none" }).modelRetryWaitsMs).toEqual([]);
    for (const waits of ["61", "-1", "2,x", "1,1,1,1,1,1,1,1,1,1,1", "0.0001"]) {
      expect(() => loadConfig({ ...base, AGENT_CORE_MODEL_RETRY_WAITS_SECONDS: waits })).toThrow(/^AGENT_CORE_MODEL_RETRY_WAITS_SECONDS must be up to 10 waits in seconds, each from 0 to 60, separated by commas, or none$/);
    }
  });

  it("keeps memory 30 days unless AGENT_CORE_MEMORY_RETENTION_DAYS says otherwise", () => {
    expect(loadConfig(base).memoryRetentionDays).toBe(30);
    expect(loadConfig({ ...base, AGENT_CORE_MEMORY_RETENTION_DAYS: "7" }).memoryRetentionDays).toBe(7);
  });

  it("checks the ownership lock every 10 s and lets Postgres free a silent holder's lock after 60 s unless settings say otherwise", () => {
    expect(loadConfig(base).ownership).toEqual({ checkSeconds: 10, timeoutSeconds: 60 });
    expect(loadConfig({ ...base, AGENT_CORE_OWNERSHIP_CHECK_SECONDS: "5", AGENT_CORE_OWNERSHIP_TIMEOUT_SECONDS: "30" }).ownership).toEqual({ checkSeconds: 5, timeoutSeconds: 30 });
    // Two missed checks must fit inside the timeout, or a cut-off holder could still admit after Postgres freed its lock.
    expect(() => loadConfig({ ...base, AGENT_CORE_OWNERSHIP_CHECK_SECONDS: "10", AGENT_CORE_OWNERSHIP_TIMEOUT_SECONDS: "29" })).toThrow("AGENT_CORE_OWNERSHIP_TIMEOUT_SECONDS must be at least three times AGENT_CORE_OWNERSHIP_CHECK_SECONDS");
    expect(() => loadConfig({ ...base, AGENT_CORE_OWNERSHIP_CHECK_SECONDS: "0" })).toThrow("AGENT_CORE_OWNERSHIP_CHECK_SECONDS must be a whole number from 1 to 60");
  });



  it("gives four run slots and each person two running, 20 an hour and 100 a day unless settings say otherwise, and the eval user its own hour and day", () => {
    expect(loadConfig({ ...base, AGENT_CORE_USER_MAX_PER_DAY: "0", AGENT_CORE_EVAL_USER_ID: "eval",
      AGENT_CORE_EVAL_USER_MAX_PER_HOUR: "0" }).limits).toMatchObject({user:{perDay:0},evalUser:{perHour:0}});
    expect(loadConfig(base).limits).toEqual({ slots: 4, user: { running: 2, perHour: 20, perDay: 100 } });
    expect(loadConfig({
      ...base, AGENT_CORE_MAX_CONCURRENT_RUNS: "8", AGENT_CORE_USER_MAX_RUNNING: "3", AGENT_CORE_USER_MAX_PER_HOUR: "30", AGENT_CORE_USER_MAX_PER_DAY: "150", AGENT_CORE_EVAL_USER_ID: "evalUser1",
    }).limits).toEqual({ slots: 8, user: { running: 3, perHour: 30, perDay: 150 }, evalUser: { id: "evalUser1", perHour: 300, perDay: 1500 } });
    expect(loadConfig({ ...base, AGENT_CORE_EVAL_USER_ID: "evalUser1", AGENT_CORE_EVAL_USER_MAX_PER_HOUR: "50", AGENT_CORE_EVAL_USER_MAX_PER_DAY: "60" }).limits.evalUser).toEqual({ id: "evalUser1", perHour: 50, perDay: 60 });
  });

  it.each([
    [{ AGENT_CORE_MAX_CONCURRENT_RUNS: "1e1" }, "AGENT_CORE_MAX_CONCURRENT_RUNS must be a whole number from 1 to 32"],
    [{ AGENT_CORE_MAX_CONCURRENT_RUNS: "2", AGENT_CORE_USER_MAX_RUNNING: "3" }, "AGENT_CORE_USER_MAX_RUNNING must be a whole number from 1 to 2"],
    [{ AGENT_CORE_USER_MAX_PER_HOUR: "50", AGENT_CORE_USER_MAX_PER_DAY: "40" }, "AGENT_CORE_USER_MAX_PER_DAY must be a whole number from 50 to 100000"],
    [{ AGENT_CORE_EVAL_USER_MAX_PER_HOUR: "300" }, "AGENT_CORE_EVAL_USER_MAX_PER_HOUR and AGENT_CORE_EVAL_USER_MAX_PER_DAY need AGENT_CORE_EVAL_USER_ID"],
    [{ AGENT_CORE_EVAL_USER_ID: "eval user" }, "AGENT_CORE_EVAL_USER_ID must be a Rocket.Chat user id"],
  ])("refuses to start on %j", (settings, message) => {
    expect(() => loadConfig({ ...base, ...settings })).toThrow(message);
  });

  it("lists no peer bots unless AGENT_CORE_PEER_BOTS names them, and refuses a malformed list without echoing it", () => {
    expect(loadConfig(base).peerBots).toEqual([]);
    const scout = { username: "@qa-agent.bot", name: "Scout", scope: "How-to questions from the public docs, and Rocket.Chat releases.", howToAsk: "/qa <question>, or mention @qa-agent.bot" };
    expect(loadConfig({ ...base, AGENT_CORE_PEER_BOTS: JSON.stringify([scout]) }).peerBots).toEqual([{ ...scout, username: "qa-agent.bot" }]);
    for (const [value, message] of [
      ["not json synthetic-peer", "AGENT_CORE_PEER_BOTS must be a JSON list of bots"],
      [JSON.stringify({ username: "x" }), "AGENT_CORE_PEER_BOTS must be a JSON list of at most 20 bots"],
      [JSON.stringify([{ ...scout, scope: "" }]), "AGENT_CORE_PEER_BOTS at position 0 (from 0) needs scope: one line of text, up to 300 characters"],
      [JSON.stringify([{ ...scout, scope: "two\nlines" }]), "AGENT_CORE_PEER_BOTS at position 0 (from 0) needs scope: one line of text, up to 300 characters"],
      [JSON.stringify([{ ...scout, username: "synthetic peer name" }]), "AGENT_CORE_PEER_BOTS at position 0 (from 0) needs username: a Rocket.Chat username such as qa-agent.bot"],
      [JSON.stringify([{ ...scout, avatar: "https://example.invalid/a.png" }]), "AGENT_CORE_PEER_BOTS at position 0 (from 0) has a field other than username, name, scope, howToAsk"],
      [JSON.stringify([scout, scout]), "AGENT_CORE_PEER_BOTS lists a username twice"],
    ] as const) {
      expect(() => loadConfig({ ...base, AGENT_CORE_PEER_BOTS: value })).toThrow(message);
      try { loadConfig({ ...base, AGENT_CORE_PEER_BOTS: value }); } catch (error) { expect(String(error)).not.toMatch(/synthetic|example\.invalid/); }
    }
  });

  it("defaults GitHub repositories to empty until configured", () => {
    expect(loadConfig(base).github.repositories).toEqual([]);
  });

  it("reads each connection from its own keys", () => {
    const config = loadConfig({
      ...base,
      AGENT_CORE_GITHUB_TOKEN: "g-token", AGENT_CORE_GITHUB_REPOSITORIES: "RocketChat/Rocket.Chat, RocketChat/Apps.Engine",
    });
    expect(config.github.credential?.toString()).toBe("[secret]");
    expect(JSON.stringify(config.github).includes("g-token")).toBe(false);
    expect(config.github).toMatchObject({ repositories: ["RocketChat/Rocket.Chat", "RocketChat/Apps.Engine"] });
    expect(config.appUrl).toBe("http://app.invalid/api/apps/public/app-id");
    // A password with URL delimiters needs no encoding as a separate part.
    expect(config.database).toEqual({ host: "db.invalid", port: 5432, user: "agent", password: "synthetic:p@ss/word#1", database: "agent" });
  });
});

describe("GitHub mode setting", () => {
  const env = { AGENT_CORE_DATABASE_URL: "postgres://agent@db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid/api/apps/public/app-id", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" };

  it("defaults to token mode and ignores any token in public mode without keeping its value", () => {
    const tokenMode = loadConfig({ ...env, AGENT_CORE_GITHUB_TOKEN: "synthetic-gh-token-012345" });
    expect(tokenMode.github.mode).toBe("token");
    expect(tokenMode.github.credential?.toString()).toBe("[secret]");
    expect(tokenMode.github.tokenIgnored).toBeUndefined();

    const publicMode = loadConfig({ ...env, AGENT_CORE_GITHUB_MODE: "public", AGENT_CORE_GITHUB_TOKEN: "synthetic-gh-token-012345" });
    expect(publicMode.github.mode).toBe("public");
    expect(publicMode.github.token).toBeUndefined();
    expect(publicMode.github.credential).toBeUndefined();
    expect(publicMode.github.tokenIgnored).toBe(true);
    expect(JSON.stringify(publicMode.github)).not.toContain("synthetic-gh-token-012345");

    const publicNoToken = loadConfig({ ...env, AGENT_CORE_GITHUB_MODE: "public" });
    expect(publicNoToken.github.mode).toBe("public");
    expect(publicNoToken.github.tokenIgnored).toBeUndefined();

    expect(() => loadConfig({ ...env, AGENT_CORE_GITHUB_MODE: "anonymous" })).toThrow("AGENT_CORE_GITHUB_MODE must be token or public");
  });
});

describe("prompt caching provider options", () => {
  it("keeps OpenRouter ZDR and data_collection deny intact and scopes promptCacheKey without PII", () => {
    const openrouter = modelProviderOptions(
      { provider: "openrouter", dataPolicy: { dataCollection: "deny", zdr: true } },
    );
    expect(openrouter).toEqual({ openrouter: { provider: { data_collection: "deny", zdr: true } } });
    expect(modelProviderOptions({ provider: "openai", dataPolicy: { class: "provider-attested" } })).toBeUndefined();

    const keyA = promptCacheKey("support", "openai/gpt-6-luna", "alpha");
    const keyB = promptCacheKey("support", "openai/gpt-6-luna", "beta");
    const keyOtherRoute = promptCacheKey("support", "openai/gpt-6-other", "alpha");
    const keyOtherTeam = promptCacheKey("ops", "openai/gpt-6-luna", "alpha");
    expect(keyA).toMatch(/^agent-core-[0-9a-f]{32}$/);
    expect(keyA).not.toBe(keyB);
    expect(keyA).not.toBe(keyOtherRoute);
    expect(keyA).not.toBe(keyOtherTeam);
    expect(keyA).not.toContain("support");
    expect(keyA).not.toContain("alpha");
  });
});
