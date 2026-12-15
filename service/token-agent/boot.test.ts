import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { postgresAdminStore, putEntry } from "../admin/store.ts";
import { contractVersion } from "../contract/version.ts";
import { type Entry, identities, postgresLedger } from "../ledger.ts";
import { createRpcServer } from "../sandbox-runner/rpc.ts";
import { readSecret } from "../sandbox-runner/secret.ts";
import { signedHeaders } from "../signing.ts";
import { versions } from "../status.ts";
import { ownDatabase } from "../test/own-database.ts";
import { skillsSource } from "../test/skills-source.ts";
import { token, tokenTestTeam } from "../test/token-agent.ts";

// The token host's real start (main.ts) on one Groq route, as a shared settings template leaves it: the OpenRouter key
// read's interval set to 60 seconds, its grace unset (30 by default) or set, which only an OpenRouter route would read.
// The host runs in its own process with the synthetic Ledger team, a real Postgres and a key file, behind the fake
// Rocket.Chat and fake Groq endpoint that service/test/token-host-boot.ts puts behind its fetch and WebSocket. It must
// log the key read as skipped, answer one question through Groq with the file's key, reach no other address, sweep
// every agent's access ledger rows past the default retention at start, and stop cleanly. Every value is synthetic.

const url = ownDatabase("token_boot");
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

/** A copy of this checkout's engine with the synthetic Ledger team beside its own, which needs no credential and no skills. */
function withLedger(root: string, copy: string): string {
  // The start reads the relay app manifest at tools/token-app/app.json (service/startup.ts).
  for (const path of ["service", "teams", "package.json", "version.txt", "CHANGELOG.md", join("tools", "token-app", "app.json")]) cpSync(join(root, path), join(copy, path), { recursive: true });
  cpSync(join(root, "service", "test", "teams", "ledger"), join(copy, "teams", "ledger"), { recursive: true });
  rmSync(join(copy, "teams", "ledger", "skills.json"), { force: true });
  symlinkSync(join(root, "node_modules"), join(copy, "node_modules"));
  return copy;
}

/** Runs `work` on its own client to the test database, closed after it. */
async function withClient<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try { return await work(client); } finally { await client.end(); }
}

/** Access ledger rows in the host's schema before it starts: one past the retention period for the host's agent and one for another, one within it. */
const seedLedger = (schema: string) => withClient(async (client) => {
  const sql = { none: (query: string, values?: unknown[]) => client.query(query, values), manyOrNone: async <T>(query: string, values?: unknown[]) => (await client.query(query, values)).rows as T[], one: async <T>(query: string, values?: unknown[]) => (await client.query(query, values)).rows[0] as T };
  await client.query(`create schema if not exists "${schema}"`);
  const row = (daysAgo: number, recordId: string): Entry => ({ at: new Date(Date.now() - daysAgo * 86_400_000), callId: randomUUID(), tool: "jira_read_issue", system: "jira", identity: identities.jira.label, recordType: "issue", recordId, outcome: "ok", status: null, excluded: 0, userId: "user-asker-1", username: "asker.one", via: "asker", roomId: "room-1", threadId: null, runId: null });
  await (await postgresLedger(sql, schema, 365, "other-agent")).write([row(400, "SUP-1")]);
  await (await postgresLedger(sql, schema, 365, "boot")).write([row(366, "SUP-2"), row(1, "SUP-3")]);
});

/** The host started in its own process on `env` (beside the synthetic basics), run until the harness stops it. */
async function boot(env: (files: string, file: (name: string, text: string) => string) => Record<string, string>) {
  const release = withLedger(join(import.meta.dirname, "..", ".."), mkdtempSync(join(tmpdir(), "token-boot-release-")));
  const files = mkdtempSync(join(tmpdir(), "token-boot-files-"));
  cleanups.push(() => { for (const dir of [release, files]) rmSync(dir, { recursive: true, force: true }); });
  const file = (name: string, text: string) => { writeFileSync(join(files, name), text, { mode: 0o600 }); return join(files, name); };
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(release, "service", "test", "token-host-boot.ts")).href, "service/token-agent/main.ts"], {
    cwd: release, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env["PATH"] ?? "", AGENT_CORE_TEAM: "ledger", AGENT_CORE_SKILLS_DIR: join(files, "no-skills"),
      AGENT_CORE_DATABASE_URL: url ?? "", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
      TOKEN_AGENT_RC_URL: "https://rc.boot.invalid", TOKEN_AGENT_RELAY_SECRET_FILE: file("relay-secret", "synthetic-relay-secret-synthetic-relay"), TOKEN_AGENT_HOST: "127.0.0.1", TOKEN_AGENT_PORT: "0",
      ...env(files, file),
    },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const code = await new Promise<number | null>((resolve) => { child.on("exit", resolve); });
  const lines = output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { code, output, events: (name: string) => lines.filter((line) => line["event"] === name) };
}

/** A free loopback port for one boot, so the harness can GET the server main.ts binds. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((error) => { if (error !== undefined) reject(error); else resolve(port); });
    });
  });
}

const groqKey = "synthetic-groq-boot-value-0001";
const bootAgent = { agentId: "boot", userId: "bot-boot-1", username: "boot-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "ledger", flushMs: 250, maxEditsPerTurn: 3 } };

describe.skipIf(url === undefined)("the token host's start on a routes document", () => {
  // Two routes: Groq with its key file, and OpenAI whose key file is not there.
  const routes = (files: string, groqFile: string) => JSON.stringify({ version: 1, routes: [
    { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: groqFile, class: "unmetered", dailyCallCap: 5, dataPolicy: { class: "provider-attested" } },
    { id: "openai/gpt-6-luna", provider: "openai", modelId: "gpt-6-luna", apiKeyFile: join(files, "model-keys", "openai_api_key"), class: "priced", prices: { input: "1", cachedInput: "0.5", output: "2" }, dailyCapUsd: "1", dataPolicy: { class: "provider-attested" } },
  ] });

  it("uses the file's Browser ceiling at startup and in about_me without the Agents page", async () => {
    const { team, dir } = await skillsSource(tokenTestTeam(), { "preview-guide": ["needs: browser-preview"] });
    cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
    const run = await boot((files, file) => {
      const secret = file("runner-key", randomUUID());
      const socket = join(files, "runner.sock");
      const runner = createRpcServer(readSecret(secret), {
        concurrency: 1, exec: async () => { throw new Error("unexpected command"); }, render: async () => { throw new Error("unexpected render"); },
        doctor: async () => ({ isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "synthetic", browser: true }),
      });
      runner.listen(socket);
      cleanups.push(() => { runner.close(); });
      mkdirSync(join(files, "workspace"), { mode: 0o700 });
      const profile = { skills: { commit: team.skills?.commit, ids: ["preview-guide"] }, model: { provider: "groq", id: "openai/gpt-oss-20b" } };
      const registry = { pageBrowser: "allow", agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile }] };
      return { TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", routes(files, file("groq_api_key", groqKey))), TOKEN_AGENT_SCHEMA: "boot_browser",
        TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)), AGENT_CORE_SKILLS_DIR: dir, BOOT_TEST_GROQ_KEY: groqKey, BOOT_TEST_ABOUT_ME: "1",
        TOKEN_AGENT_RELAY_UPDATE_URL: "https://relay.boot.invalid/update", TOKEN_AGENT_RELAY_APP_ID: "app-boot-1", TOKEN_AGENT_WORKSPACE_ROOT: join(files, "workspace"),
        TOKEN_AGENT_SANDBOX_URL: "unix:" + socket, TOKEN_AGENT_SANDBOX_SECRET_FILE: secret };
    });
    expect({ code: run.code, startup: run.events("token-agent-capabilities")[0]?.["skillStates"], answer: run.events("boot-test-answered")[0]?.["aboutMe"] }).toMatchObject({
      code: 0, startup: [{ skill: "preview-guide", state: "ready" }],
      answer: { skillStates: [{ skill: "preview-guide", state: "greyed", reason: "Needs a browser preview: an administrator enables Browser and Files for this agent and room." }] },
    });
  }, 90_000);

  it("starts with the route whose key file cannot be read marked unavailable alone, and answers about itself on the agent's own route", async () => {
    const run = await boot((files, file) => {
      mkdirSync(join(files, "model-keys"));
      writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
      const registry = { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile: { model: { provider: "groq", id: "openai/gpt-oss-20b" } } }] };
      return { TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", routes(files, join(files, "model-keys", "groq_api_key"))), TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)), TOKEN_AGENT_SCHEMA: "boot_routes", BOOT_TEST_GROQ_KEY: groqKey, BOOT_TEST_ABOUT_ME: "1" };
    });
    expect(run.events("token-agent-startup-failed"), run.output.slice(0, 4000)).toEqual([]);
    expect(run.events("token-agent-model-route-unavailable")).toEqual([expect.objectContaining({ routeId: "openai/gpt-6-luna", provider: "openai", reason: "route-key-unreadable", keyRefusal: "model-key-file-missing" })]);
    // The start names each route it starts with by provider, model and data-policy class, never a key or an address.
    expect(run.events("token-agent-capabilities").map((line) => line["routes"])).toEqual([[
      { provider: "groq", model: "openai/gpt-oss-20b", dataPolicy: "provider-attested" },
      { provider: "openai", model: "gpt-6-luna", dataPolicy: "provider-attested" },
    ]]);
    // The model asked about_me first: the release's own versions and changelog, this agent's id, name and route.
    const release = versions(join(import.meta.dirname, "..", ".."));
    expect(run.events("boot-test-answered")).toEqual([{ event: "boot-test-answered", asked: true, groqCalls: 2, groqAuthorized: true, refusedOrigins: [], aboutMe: expect.objectContaining({
      agentId: "boot", name: "boot-bot", model: "groq/openai/gpt-oss-20b", serviceVersion: release.version, appVersion: release.appVersion, contractVersion,
      recentReleases: expect.arrayContaining([expect.objectContaining({ version: release.version })]) as unknown,
    }) as unknown }]);
    expect(run.code).toBe(0);
    expect(run.output).not.toContain(groqKey);
  }, 90_000);

  it("starts offline on a private model address, holds back the public tools its agent ticks, answers, and reaches nothing else", async () => {
    // AGENT_CORE_OFFLINE with one operator-local route and Rocket.Chat on a private address: the Ledger team's tools all reach public hosts, so the host holds
    // every one back and the agent that ticks two of them still starts. The fake model sits at a private address; any
    // other fetch is refused and noted, so `refusedOrigins` empty means nothing else was asked for.
    const run = await boot((files, file) => {
      mkdirSync(join(files, "model-keys"));
      writeFileSync(join(files, "model-keys", "local_api_key"), groqKey, { mode: 0o400 });
      const registry = { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile: { tools: ["docs_search", "github_latest_releases"] } }] };
      return {
        AGENT_CORE_OFFLINE: "true", AGENT_CORE_ROCKETCHAT_APP_URL: "http://10.0.0.6:3000", AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b",
        TOKEN_AGENT_RC_URL: "https://10.0.0.5", BOOT_TEST_RC_ORIGIN: "https://10.0.0.5",
        AGENT_CORE_MODEL_URL: "http://10.0.0.9:8000/openai/v1", AGENT_CORE_MODEL_PLAIN_HTTP: "http://10.0.0.9:8000/openai/v1",
        AGENT_CORE_MODEL_API_KEY_FILE: join(files, "model-keys", "local_api_key"), AGENT_CORE_MODEL_DATA_POLICY: "operator-local", AGENT_CORE_MODEL_ROUTE_CLASS: "local",
        TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)), TOKEN_AGENT_SCHEMA: "boot_offline",
        BOOT_TEST_MODEL_COMPLETIONS: "http://10.0.0.9:8000/openai/v1/chat/completions", BOOT_TEST_GROQ_KEY: groqKey, BOOT_TEST_ABOUT_ME: "1",
      };
    });
    expect(run.events("token-agent-startup-failed"), run.output.slice(0, 4000)).toEqual([]);
    expect(run.events("offline-profile-active")).toEqual([expect.objectContaining({ docs: "off", heldTools: 3, modelRoutes: 1, connectors: "private-only", telemetry: "off" })]);
    expect(run.events("boot-test-answered")).toEqual([{ event: "boot-test-answered", asked: true, groqCalls: 2, groqAuthorized: true, refusedOrigins: [], aboutMe: expect.objectContaining({
      tools: [], offline: expect.stringMatching(/Docs search, Docs page, Latest releases are not available/) as unknown,
    }) as unknown }]);
    expect(run.code).toBe(0);
  }, 90_000);

  it("does not start when no route's key file can be read", async () => {
    const run = await boot((files, file) => ({
      TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", routes(files, join(files, "model-keys", "groq_api_key"))),
      TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify({ agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile: { model: { provider: "groq", id: "openai/gpt-oss-20b" } } }] })), TOKEN_AGENT_SCHEMA: "boot_routes_none",
    }));
    expect(run.events("token-agent-model-route-unavailable").map((line) => line["routeId"])).toEqual(["groq/openai/gpt-oss-20b", "openai/gpt-6-luna"]);
    expect(run.events("token-agent-startup-failed")).toEqual([expect.objectContaining({ step: "model routes", reason: "token-agent-no-healthy-model-route" })]);
    expect(run.code).toBe(1);
  }, 90_000);

  it("does not start, and no agent listens, when the access ledger cannot be upgraded before anything runs", async () => {
    const schema = `boot_ledger_locked_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    // The ledger as release 0.9.1 left it, held by a long reader such as pg_dump: its upgrade cannot take its lock.
    await withClient(async (client) => {
      await client.query(`create schema if not exists "${schema}"`);
      await client.query(`create table "${schema}".agent_core_access_ledger (id bigserial primary key, at timestamptz not null default now(), call_id uuid not null, tool text not null,
        system text not null, identity text not null, record_type text, record_id text, outcome text not null check (outcome in ('ok', 'error', 'refused')), status integer,
        excluded integer not null default 0, user_id text not null, username text not null, via text not null check (via in ('asker', 'trigger')), room_id text, thread_id text, run_id text,
        agent_id text not null default 'boot')`);
    });
    const reader = new pg.Client({ connectionString: url });
    await reader.connect();
    try {
      await reader.query("begin");
      await reader.query(`lock table "${schema}".agent_core_access_ledger in access share mode`);
      const run = await boot((files, file) => {
        mkdirSync(join(files, "model-keys"));
        writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
        const registry = { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile: { model: { provider: "groq", id: "openai/gpt-oss-20b" } } }] };
        return { TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", routes(files, join(files, "model-keys", "groq_api_key"))), TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)), TOKEN_AGENT_SCHEMA: schema, BOOT_TEST_GROQ_KEY: groqKey };
      });
      expect(run.events("token-agent-startup-failed")).toEqual([expect.objectContaining({ step: "database", errorCode: "55P03" })]);
      expect([run.events("token-agent-listening"), run.events("boot-test-answered"), run.code]).toEqual([[], [], 1]);
    } finally {
      await reader.query("rollback");
      await reader.end();
      await withClient(async (client) => { await client.query(`drop schema if exists "${schema}" cascade`); });
    }
  }, 90_000);

  // GET /healthz on the process main.ts serves. These boots set no page URL, so the Agents page source is not started.
  for (const actions of [false, true] as const) {
    it(`reports connectorActions ${String(actions)} on GET /healthz when connector actions are ${actions ? "on" : "unset"}`, async () => {
      const port = await freePort();
      const adminPort = await freePort();
      const run = await boot((files, file) => {
        mkdirSync(join(files, "model-keys"));
        writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
        const agent = { ...bootAgent, roomScope: { ...bootAgent.roomScope, onlyListedRooms: false } };
        const registry = { agents: [{ agent, credentialGroups: ["github"], tokenFile: file("bot-token", token), profile: { model: { provider: "groq", id: "openai/gpt-oss-20b" } } }] };
        return {
          ...(actions && { TOKEN_AGENT_ROOM_CEILING: "room-1" }),
          TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", routes(files, join(files, "model-keys", "groq_api_key"))),
          TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)),
          TOKEN_AGENT_SCHEMA: actions ? "boot_health_on" : "boot_health_off",
          BOOT_TEST_GROQ_KEY: groqKey, BOOT_TEST_HEALTHZ: "1", TOKEN_AGENT_PORT: String(port),
          TOKEN_AGENT_RELAY_UPDATE_URL: "https://relay.boot.invalid/update", TOKEN_AGENT_RELAY_APP_ID: "app-boot-1",
          ...(actions ? { TOKEN_AGENT_CONNECTOR_ACTIONS: "true" } : {
            TOKEN_AGENT_APPROVAL_EXPIRY_HOURS: "stale", TOKEN_AGENT_OAUTH_REDIRECT_URL: "https://relay.boot.invalid/oauth-callback",
            TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_PORT: String(adminPort),
            TOKEN_AGENT_ADMIN_TOKEN_FILE: file("root", "synthetic-admin-root".repeat(3)),
            TOKEN_AGENT_ADMIN_KEK_FILE: file("kek", JSON.stringify({ activeKeyId: "one", keys: { one: Buffer.alloc(32, 7).toString("base64") } })),
            TOKEN_AGENT_CONNECTORS_FILE: file("connectors.json", JSON.stringify({ version: 2, connectors: [], zones: [] })),
          }),
        };
      });
      expect(run.events("token-agent-startup-failed"), run.output.slice(0, 4000)).toEqual([]);
      const warnings = actions ? [] : [{ code: "room-limit-advised", agentId: "boot", groups: ["github"] }];
      expect(run.events("boot-test-healthz")).toEqual([{ event: "boot-test-healthz", healthz: { status: 200, body: expect.objectContaining({ connectorActions: actions, warnings }) as unknown } }]);
      expect(run.events("room-limit-advised")).toMatchObject(actions ? [] : [{ event: "room-limit-advised", agents: 1, groups: 1 }]);
      expect(run.code).toBe(0);
    }, 90_000);
  }
});

describe.skipIf(url === undefined)("an admin-on start with no agent yet, on one Groq route", () => {
  // A stock install with the admin layer on has no agent until an admin creates the first, and may have no registry
  // file. It must start, say on /healthz that it waits for one, and answer with the first agent the admin API creates,
  // with no restart and no file edited. A file agent that ran here, or the admin layer off, still refuses such a start.
  const operatorToken = "synthetic-admin-operator-token-0001-abcdef";
  const start = (schema: string, more: (registry: string, file: (name: string, text: string) => string) => Record<string, string>) => boot((files, file) => {
    mkdirSync(join(files, "model-keys"));
    writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
    return {
      AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_API_KEY_FILE: join(files, "model-keys", "groq_api_key"),
      AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5",
      TOKEN_AGENT_SCHEMA: schema, TOKEN_AGENT_REGISTRY: join(files, "agents", "registry.json"), BOOT_TEST_GROQ_KEY: groqKey,
      ...more(join(files, "agents", "registry.json"), file),
    };
  });
  const adminOn = (file: (name: string, text: string) => string, port: number) => ({
    TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_PORT: String(port), TOKEN_AGENT_ADMIN_TOKEN_FILE: file("admin-token", operatorToken),
    TOKEN_AGENT_ADMIN_KEK_FILE: file("kek", JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } })),
  });
  const writeRegistry = (path: string, registry: unknown): void => { mkdirSync(dirname(path)); writeFileSync(path, JSON.stringify(registry), { mode: 0o600 }); };

  it("holds only the file agent across a restart after an admin narrows the limit, then resumes it on clear", async () => {
    const [port, adminPort] = [await freePort(), await freePort()];
    const schema = `boot_rooms_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const run = (mode: string) => start(schema, (path, file) => {
      writeRegistry(path, { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token) }] });
      return { ...adminOn(file, adminPort), TOKEN_AGENT_PORT: String(port), BOOT_TEST_ADMIN_PORT: String(adminPort),
        BOOT_TEST_ADMIN_TOKEN: operatorToken, BOOT_TEST_ROOM_LIMIT: mode };
    });
    const first = await run("set");
    expect(first.events("boot-test-room-limit")).toMatchObject([{ put: { status: 200, held: ["boot"] } }]);
    // A later PUT to clear the limit committed but failed to publish. It must not start the agent, even briefly.
    const pool = new pg.Pool({ connectionString: url });
    try {
      await postgresAdminStore(pool, schema).withFence(async (tx) => {
        const by = { kind: "bootstrap", id: "engine" } as const;
        const revision = await putEntry(tx, schema, "host", "room_ceiling", { owner: "admin" }, "admin-api", by);
        await putEntry(tx, schema, "host", "room_ceiling@held", { revision, reason: "publish-refused" }, "admin-api", by);
      });
    } finally { await pool.end(); }
    const next = await run("clear");
    expect(next.events("token-agent-capabilities")).toMatchObject([{ agents: 0 }]);
    expect(next.events("boot-test-room-limit")).toMatchObject([{
      healthz: { body: { agents: [], admin: { agents: { held: [{ agentId: "boot", reason: "room-not-allowed", advice: expect.stringContaining("ask an administrator or the operator to allow them") as unknown }] } } } },
      put: { status: 200, held: [] }, listening: true,
    }]);
    expect([first.code, next.code]).toEqual([0, 0]);
  }, 90_000);

  it("starts with no registry file, waits on /healthz, and answers with the first agent the admin API creates", async () => {
    const [port, adminPort] = [await freePort(), await freePort()];
    const run = await start("boot_first_agent", (_, file) => ({ ...adminOn(file, adminPort), TOKEN_AGENT_PORT: String(port), BOOT_TEST_FIRST_AGENT: "1", BOOT_TEST_ADMIN_PORT: String(adminPort), BOOT_TEST_ADMIN_TOKEN: operatorToken }));
    expect(run.events("token-agent-startup-failed"), run.output.slice(0, 4000)).toEqual([]);
    expect(run.events("boot-test-answered"), JSON.stringify(["boot-test-timeout", "token-agent-start-failed", "admin-auth-refused", "admin-request-failed", "admin-publish-failed", "admin-mutation"].flatMap(run.events))).toEqual([expect.objectContaining({ asked: true, groqCalls: 1, refusedOrigins: [], create: 201,
      healthz: { status: 200, body: expect.objectContaining({ listening: false, noAgentYet: true, agents: [] }) as unknown } })]);
    expect(run.code).toBe(0);
  }, 90_000);

  it("reports the skills of a host waiting for its first agent as healthy, with no agent listed", async () => {
    const [port, adminPort] = [await freePort(), await freePort()];
    const run = await start("boot_first_skills", (_, file) => ({ ...adminOn(file, adminPort), TOKEN_AGENT_PORT: String(port), BOOT_TEST_FIRST_AGENT: "skills", BOOT_TEST_ADMIN_PORT: String(adminPort), BOOT_TEST_ADMIN_TOKEN: operatorToken }));
    expect(run.events("boot-test-first-skills"), run.output.slice(0, 4000)).toEqual([{ event: "boot-test-first-skills",
      healthz: { status: 200, body: expect.objectContaining({ noAgentYet: true }) as unknown }, skills: { status: 200, healthy: true, agents: [] } }]);
    expect(run.code).toBe(0);
  }, 90_000);

  it("stops waiting once the first agent exists, even created as a draft", async () => {
    const [port, adminPort] = [await freePort(), await freePort()];
    const run = await start("boot_first_draft", (_, file) => ({ ...adminOn(file, adminPort), TOKEN_AGENT_PORT: String(port), BOOT_TEST_FIRST_AGENT: "draft", BOOT_TEST_ADMIN_PORT: String(adminPort), BOOT_TEST_ADMIN_TOKEN: operatorToken }));
    expect(run.events("boot-test-first-draft"), run.output.slice(0, 4000)).toEqual([{ event: "boot-test-first-draft", create: 201,
      healthz: expect.objectContaining({ status: 200 }) as unknown, after: { status: 503, body: expect.not.objectContaining({ noAgentYet: true }) as unknown } }]);
    expect(run.code).toBe(0);
  }, 90_000);

  // The last agent's removal closes its presence at once, while its retirement still has to end the bot's token. Until
  // the release is confirmed the host is not waiting for a first agent: a 200 then would hide a token still live.
  const retireFirst = async (schema: string, logout: Record<string, string>) => {
    const [port, adminPort] = [await freePort(), await freePort()];
    const run = await start(schema, (_, file) => ({ ...adminOn(file, adminPort), TOKEN_AGENT_PORT: String(port), BOOT_TEST_FIRST_AGENT: "retire", BOOT_TEST_ADMIN_PORT: String(adminPort), BOOT_TEST_ADMIN_TOKEN: operatorToken, ...logout }));
    expect(run.code, run.output.slice(0, 4000)).toBe(0);
    return run.events("boot-test-first-retire");
  };
  const notWaiting = { status: 503, body: expect.not.objectContaining({ noAgentYet: expect.anything() as unknown }) as unknown };

  it("waits for a first agent again only once the last one's retirement is released", async () => {
    expect(await retireFirst("boot_first_retire_held", { BOOT_TEST_LOGOUT: "held" })).toEqual([{ event: "boot-test-first-retire", remove: 200, unconfirmed: true, during: notWaiting,
      released: true, after: { status: 200, body: expect.objectContaining({ listening: false, noAgentYet: true, agents: [] }) as unknown } }]);
  }, 90_000);

  it("does not wait for a first agent while the last one's retirement stays pending", async () => {
    expect(await retireFirst("boot_first_retire_pending", {})).toEqual([{ event: "boot-test-first-retire", remove: 200, unconfirmed: true, during: notWaiting }]);
  }, 90_000);

  it("refuses a start with no registry file once a file agent ran here, and with the admin layer off", async () => {
    const [port, adminPort] = [await freePort(), await freePort()];
    const ran = await start("boot_file_ran", (registry, file) => {
      writeRegistry(registry, { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token) }] });
      return { ...adminOn(file, adminPort), TOKEN_AGENT_PORT: String(port), BOOT_TEST_HEALTHZ: "1" };
    });
    expect([ran.events("token-agent-startup-failed"), ran.code, ran.events("admin-listening").length], ran.output.slice(0, 4000)).toEqual([[], 0, 1]);
    // Its file gone, a start would otherwise read no agents and retire that one. It refuses before the admin layer opens.
    const gone = await start("boot_file_ran", (_, file) => adminOn(file, adminPort));
    expect([gone.code, gone.events("token-agent-startup-failed"), gone.events("admin-listening")]).toEqual([1, [expect.objectContaining({ step: "agent ids", errorCode: "ENOENT" })], []]);
    for (const empty of [false, true]) {
      const off = await start(`boot_off_${String(empty)}`, (registry) => { if (empty) writeRegistry(registry, { agents: [] }); return {}; });
      expect([off.code, off.events("token-agent-listening"), off.events("token-agent-startup-failed")[0]?.["errorCode"]]).toEqual([1, [], empty ? undefined : "ENOENT"]);
    }
  }, 180_000);
});

describe.skipIf(url === undefined)("an admin agent beside a file agent, on one Groq route", () => {
  // A host with one file agent and the admin layer on: an admin create, edit and removal each publish to the running
  // host through its reload, which parses what it applies as an operator's file, and the removal's retirement settles
  // while it runs, or at the next start when the workspace could not confirm it before. Every value is synthetic.
  const operatorToken = "synthetic-admin-operator-token-0002-abcdef";
  const start = (schema: string, kek: string, env: Record<string, string>) => boot((files, file) => {
    mkdirSync(join(files, "model-keys"));
    writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
    return {
      AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_API_KEY_FILE: join(files, "model-keys", "groq_api_key"),
      AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5",
      TOKEN_AGENT_SCHEMA: schema, TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify({ agents: [{ agent: bootAgent, tokenFile: file("bot-token", token) }] })), BOOT_TEST_GROQ_KEY: groqKey,
      TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_PORT: env["BOOT_TEST_ADMIN_PORT"] ?? "", TOKEN_AGENT_ADMIN_TOKEN_FILE: file("admin-token", operatorToken), TOKEN_AGENT_ADMIN_KEK_FILE: file("kek", kek),
      BOOT_TEST_ADMIN_TOKEN: operatorToken, ...env,
    };
  });
  const kek = (): string => JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } });
  const failures = (run: Awaited<ReturnType<typeof boot>>): string => JSON.stringify(["token-agent-startup-failed", "admin-publish-failed", "admin-request-failed", "token-agent-reload"].flatMap(run.events));

  it("creates, edits and removes an admin agent on the running host, and settles its retirement", async () => {
    const run = await start("boot_admin_agent", kek(), { BOOT_TEST_ADMIN_PORT: String(await freePort()), BOOT_TEST_ADMIN_AGENT: "1", BOOT_TEST_LOGOUT: "1" });
    expect(run.events("boot-test-admin-agent"), failures(run)).toEqual([{ event: "boot-test-admin-agent", create: 201, listened: true, edit: 200, remove: 200, stopped: true, held: "retired", revoked: true }]);
    expect(run.code).toBe(0);
  }, 90_000);

  it("settles at the next start a retirement the workspace could not confirm before", async () => {
    const [key, adminPort] = [kek(), String(await freePort())];
    const first = await start("boot_admin_retiring", key, { BOOT_TEST_ADMIN_PORT: adminPort, BOOT_TEST_ADMIN_AGENT: "1" });
    expect(first.events("boot-test-admin-agent"), failures(first)).toEqual([{ event: "boot-test-admin-agent", create: 201, listened: true, edit: 200, remove: 200, stopped: true, held: "revoke-unconfirmed", revoked: false }]);
    const next = await start("boot_admin_retiring", key, { BOOT_TEST_ADMIN_PORT: adminPort, BOOT_TEST_ADMIN_SETTLE: "1", BOOT_TEST_LOGOUT: "1" });
    expect(next.events("boot-test-admin-agent"), failures(next)).toEqual([{ event: "boot-test-admin-agent", held: "retired", revoked: true }]);
    expect([first.code, next.code]).toEqual([0, 0]);
  }, 150_000);
});

describe.skipIf(url === undefined)("the token host's start on one Groq route", () => {
  for (const grace of [undefined, "30"] as const) {
    it(`skips OpenRouter's key read with TOKEN_AGENT_KEY_READ_SECONDS 60 and the grace ${grace ?? "unset"}, answers through Groq and sweeps the expired ledger rows`, async () => {
      const release = withLedger(join(import.meta.dirname, "..", ".."), mkdtempSync(join(tmpdir(), "token-boot-release-")));
      const files = mkdtempSync(join(tmpdir(), "token-boot-files-"));
      cleanups.push(() => { for (const dir of [release, files]) rmSync(dir, { recursive: true, force: true }); });
      const file = (name: string, text: string, mode = 0o600) => { writeFileSync(join(files, name), text, { mode }); return join(files, name); };
      mkdirSync(join(files, "model-keys"));
      const groqKey = "synthetic-groq-boot-value-0001";
      writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
      const schema = `boot_${grace === undefined ? "default" : "set"}`;
      await seedLedger(schema);
      const agent = { agentId: "boot", userId: "bot-boot-1", username: "boot-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "ledger", flushMs: 250, maxEditsPerTurn: 3 } };
      const child = spawn(process.execPath, ["--import", pathToFileURL(join(release, "service", "test", "token-host-boot.ts")).href, "service/token-agent/main.ts"], {
        cwd: release, stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env["PATH"] ?? "", AGENT_CORE_TEAM: "ledger", AGENT_CORE_SKILLS_DIR: join(files, "no-skills"),
          AGENT_CORE_DATABASE_URL: url ?? "", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
          // The single-route Groq baseline: class, call cap and key file, and no OpenRouter setting.
          AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b", AGENT_CORE_MODEL_API_KEY_FILE: join(files, "model-keys", "groq_api_key"),
          AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5",
          TOKEN_AGENT_KEY_READ_SECONDS: "60", ...(grace === undefined ? {} : { TOKEN_AGENT_KEY_READ_GRACE_SECONDS: grace }),
          TOKEN_AGENT_RC_URL: "https://rc.boot.invalid", TOKEN_AGENT_RECORD: file("record.json", JSON.stringify(agent)), TOKEN_AGENT_TOKEN_FILE: file("bot-token", token),
          TOKEN_AGENT_RELAY_SECRET_FILE: file("relay-secret", "synthetic-relay-secret-synthetic-relay"), TOKEN_AGENT_HOST: "127.0.0.1", TOKEN_AGENT_PORT: "0",
          TOKEN_AGENT_SCHEMA: schema, BOOT_TEST_GROQ_KEY: groqKey,
        },
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
      const code = await new Promise<number | null>((resolve) => { child.on("exit", resolve); });
      const lines = output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, unknown>);
      const events = (name: string) => lines.filter((line) => line["event"] === name);
      expect(events("token-agent-startup-failed"), output.slice(0, 4000)).toEqual([]);
      expect(events("token-agent-key-ceiling-skipped")).toEqual([expect.objectContaining({ reason: "no-openrouter-route" })]);
      expect(events("boot-test-answered")).toEqual([{ event: "boot-test-answered", asked: true, groqCalls: 1, groqAuthorized: true, refusedOrigins: [] }]);
      expect(code).toBe(0);
      // The start's ledger sweep removed both agents' expired rows, kept the newer one, and logged only the count and the period.
      expect(events("ledger-swept")).toEqual([expect.objectContaining({ event: "ledger-swept", deleted: 2, retentionDays: 365 })]);
      expect(Object.keys(events("ledger-swept")[0] ?? {}).sort()).toEqual(["at", "deleted", "event", "retentionDays"]);
      const kept = await withClient((client) => client.query<{ record_id: string }>(`select record_id from "${schema}".agent_core_access_ledger order by record_id`));
      expect(kept.rows.map((found) => found.record_id)).toEqual(["SUP-3"]);
      // The key never reaches a log line.
      expect(output).not.toContain(groqKey);
    }, 90_000);
  }
});

describe("the token host's start on a route that does not state its provider", () => {
  it("logs the fixed reason and the missing settings' names, never a value, so the operator knows what to add", async () => {
    const key = "synthetic-unstated-model-value-0001";
    const run = await boot(() => ({ AGENT_CORE_MODEL_API_KEY: key, AGENT_CORE_MODEL: "openai/gpt-oss-20b" }));
    expect(run.code).toBe(1);
    expect(run.events("token-agent-startup-failed")).toEqual([expect.objectContaining({ step: "configuration", errorClass: "ModelProviderRequired", reason: "model-provider-required", settings: ["AGENT_CORE_MODEL_PROVIDER"] })]);
    expect(run.output).not.toContain(key);
    expect(run.output).not.toContain("openai/gpt-oss-20b");
  }, 30_000);

  it("stops an offline start that keeps a public model route and names the settings to change, never a value", async () => {
    const key = "synthetic-offline-public-value-0001";
    const run = await boot(() => ({
      AGENT_CORE_OFFLINE: "true", AGENT_CORE_ROCKETCHAT_APP_URL: "http://10.0.0.6:3000", AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL: "openai/gpt-oss-20b",
      AGENT_CORE_MODEL_API_KEY: key, AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5",
    }));
    expect(run.code).toBe(1);
    expect(run.events("token-agent-startup-failed")).toEqual([expect.objectContaining({ step: "configuration", reason: "offline-public-destination", settings: ["AGENT_CORE_MODEL_DATA_POLICY", "AGENT_CORE_OFFLINE"] })]);
    expect(run.output).not.toContain(key);
  }, 30_000);
});

describe.skipIf(url === undefined)("the token host's start on a route named by a key", () => {
  it("refuses a model id shaped like a key or holding a configured one, before the start line names the route", async () => {
    const key = "synthetic-groq-boot-value-0002";
    const groqRoute = { AGENT_CORE_MODEL_PROVIDER: "groq", AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5", AGENT_CORE_MODEL_API_KEY: key };
    const registry = (file: (name: string, text: string) => string) => ({ TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify({ agents: [{ agent: bootAgent, tokenFile: file("bot-token", token) }] })) });
    // Another provider's key pasted as the model: refused by its shape when the settings are read.
    const pasted = `sk-or-v1-${"0123456789abcdef".repeat(4)}`;
    const shaped = await boot((_files, file) => ({ ...groqRoute, AGENT_CORE_MODEL: pasted, ...registry(file) }));
    // The route's own key, of no known shape, pasted as the model: refused at the start once the key is held.
    const own = await boot((_files, file) => ({ ...groqRoute, AGENT_CORE_MODEL: key, ...registry(file) }));
    for (const [run, step] of [[shaped, "configuration"], [own, "model routes"]] as const) {
      expect(run.code).toBe(1);
      expect(run.events("token-agent-startup-failed")).toEqual([expect.objectContaining({ step, errorClass: "ModelRouteRefusal", reason: "model-route-key-shaped", settings: ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"] })]);
      expect(run.events("token-agent-capabilities")).toEqual([]);
    }
    expect(shaped.output).not.toContain(pasted);
    expect(own.output).not.toContain(key);
  }, 60_000);

  it("refuses a route whose model id holds another route's key before any line names a route, though its own key cannot be read", async () => {
    const run = await boot((files, file) => {
      mkdirSync(join(files, "model-keys"));
      writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
      const groq = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: join(files, "model-keys", "groq_api_key"), class: "unmetered", dailyCallCap: 5, dataPolicy: { class: "provider-attested" } };
      // The Groq key, of no known shape, pasted as another route's model id; that route's own key file is not there.
      const pasted = { ...groq, id: `openai/${groqKey}`, provider: "openai", modelId: groqKey, apiKeyFile: join(files, "model-keys", "openai_api_key") };
      const registry = { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile: { model: { provider: "groq", id: "openai/gpt-oss-20b" } } }] };
      return { TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", JSON.stringify({ version: 1, routes: [groq, pasted] })), TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)), TOKEN_AGENT_SCHEMA: "boot_routes_named" };
    });
    expect(run.code).toBe(1);
    expect(run.events("token-agent-startup-failed")).toEqual([expect.objectContaining({ step: "model routes", errorClass: "ModelRouteRefusal", reason: "model-route-key-shaped", settings: ["TOKEN_AGENT_MODEL_ROUTES_FILE"] })]);
    // No line named either route: not the unreadable one's, which would have printed the key, nor the start line.
    expect([run.events("token-agent-model-route-unavailable"), run.events("token-agent-capabilities")]).toEqual([[], []]);
    expect(run.output).not.toContain(groqKey);
  }, 30_000);
});

describe.skipIf(url === undefined)("the token host's opt-in metrics listener", () => {
  const routes = (files: string, groqFile: string) => JSON.stringify({ version: 1, routes: [
    { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: groqFile, class: "unmetered", dailyCallCap: 5, dataPolicy: { class: "provider-attested" } },
  ] });

  it("stops at configuration for a metrics port below 1024 and does not echo that port", async () => {
    const run = await boot(() => ({ TOKEN_AGENT_METRICS_PORT: "80" }));
    expect(run.code).toBe(1);
    const failed = run.events("token-agent-startup-failed");
    expect(failed).toEqual([expect.objectContaining({ event: "token-agent-startup-failed", step: "configuration" })]);
    const line = { ...(failed[0] ?? {}) };
    delete line["at"];
    expect(JSON.stringify(line)).not.toContain("80");
  }, 30_000);

  it("serves GET /metrics on the metrics port only, shows the lock and today's spend, and stops accepting before exit", async () => {
    const metricsPort = await freePort();
    const mainPort = await freePort();
    expect(metricsPort).toBeGreaterThanOrEqual(1024);
    expect(mainPort).toBeGreaterThanOrEqual(1024);
    expect(metricsPort).not.toBe(mainPort);
    const relaySecret = "synthetic-relay-secret-synthetic-relay";
    const schema = `boot_metrics_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    await withClient(async (client) => {
      await client.query(`create schema if not exists "${schema}"`);
      await client.query(`create table "${schema}".token_agent_spend (agent_id text not null, day date not null, spent_nano bigint not null default 0, reserved_nano bigint not null default 0, primary key (agent_id, day))`);
      await client.query(`insert into "${schema}".token_agent_spend (agent_id, day, spent_nano) values ('_host', (now() at time zone 'UTC')::date, 77)`);
    });
    const release = withLedger(join(import.meta.dirname, "..", ".."), mkdtempSync(join(tmpdir(), "token-boot-release-")));
    const files = mkdtempSync(join(tmpdir(), "token-boot-files-"));
    mkdirSync(join(files, "model-keys"));
    writeFileSync(join(files, "model-keys", "groq_api_key"), groqKey, { mode: 0o400 });
    const file = (name: string, text: string) => { writeFileSync(join(files, name), text, { mode: 0o600 }); return join(files, name); };
    const registry = { agents: [{ agent: bootAgent, tokenFile: file("bot-token", token), profile: { model: { provider: "groq", id: "openai/gpt-oss-20b" } } }] };
    const live: ChildProcess = spawn(process.execPath, ["--import", pathToFileURL(join(release, "service", "test", "token-host-boot.ts")).href, "service/token-agent/main.ts"], {
      cwd: release, stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env["PATH"] ?? "", AGENT_CORE_TEAM: "ledger", AGENT_CORE_SKILLS_DIR: join(files, "no-skills"),
        AGENT_CORE_DATABASE_URL: url ?? "", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
        TOKEN_AGENT_RC_URL: "https://rc.boot.invalid", TOKEN_AGENT_RELAY_SECRET_FILE: file("relay-secret", relaySecret), TOKEN_AGENT_HOST: "127.0.0.1",
        TOKEN_AGENT_PORT: String(mainPort), TOKEN_AGENT_METRICS_PORT: String(metricsPort), TOKEN_AGENT_METRICS_HOST: "127.0.0.1", BOOT_TEST_METRICS: "1", BOOT_TEST_GROQ_KEY: groqKey,
        TOKEN_AGENT_MODEL_ROUTES_FILE: file("routes.json", routes(files, join(files, "model-keys", "groq_api_key"))), TOKEN_AGENT_REGISTRY: file("registry.json", JSON.stringify(registry)), TOKEN_AGENT_SCHEMA: schema,
      },
    });
    cleanups.push(() => {
      if (live.exitCode === null) live.kill("SIGTERM");
      for (const dir of [release, files]) rmSync(dir, { recursive: true, force: true });
    });
    let raw = "";
    const seen: Record<string, unknown>[] = [];
    const waiters: ((line: Record<string, unknown>) => void)[] = [];
    let reported = 0;
    const push = (chunk: Buffer): void => {
      raw += chunk.toString("utf8");
      const complete = raw.split("\n").slice(0, -1);
      const lines = complete.flatMap((line) => {
        if (!line.startsWith("{")) return [];
        try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
      });
      for (const line of lines.slice(reported)) {
        seen.push(line);
        for (const waiter of waiters) waiter(line);
      }
      reported = lines.length;
    };
    live.stdout?.on("data", push);
    live.stderr?.on("data", push);
    const answered = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error(`metrics-boot-timeout ${raw.slice(0, 1500)}`)); }, 50_000);
      const finish = (line: Record<string, unknown>): void => {
        clearTimeout(timer);
        if (line["event"] === "boot-test-answered") resolve(line);
        else reject(new Error(JSON.stringify(line)));
      };
      const found = seen.find((line) => line["event"] === "boot-test-answered" || line["event"] === "token-agent-startup-failed");
      if (found !== undefined) { finish(found); return; }
      waiters.push((line) => {
        if (line["event"] !== "boot-test-answered" && line["event"] !== "token-agent-startup-failed") return;
        finish(line);
      });
    });
    expect(answered["event"]).toBe("boot-test-answered");
    const origin = `http://127.0.0.1:${String(mainPort)}`;
    const health = async () => (await (await fetch(`${origin}/healthz`)).json()) as { appVersion: string; relayVersion: string; relayLastSeenAt?: string };
    const send = async (appVersion?: string, sent = appVersion) => {
      const event = { kind: "status", nonce: randomUUID(), agentId: "boot", roomId: "room-1", roomType: "c", userId: "asker-1", username: "boot-asker" };
      const headers = signedHeaders(relaySecret, JSON.stringify({ ...event, appVersion }));
      const response = await fetch(`${origin}/relay`, { method: "POST", headers, body: JSON.stringify({ ...event, appVersion: sent }) });
      await response.body?.cancel();
      return response.status;
    };
    const shipped = versions(release).appVersion;
    const initial = await health();
    expect.soft(initial.relayVersion, "before first event").toBe("not seen yet");
    expect(initial.relayLastSeenAt).toBeUndefined();
    const scrape = () => fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`);
    expect((await (await scrape()).text()).split("\n").filter((line) => line.startsWith("agent_core_relay_")).join("\n")).not.toMatch(/source="seen"|last_seen/);
    expect(await send("1.2.3", "1.2.4")).toBe(401);
    expect.soft((await health()).relayVersion, "tampered event").toBe("not seen yet");
    expect(await send()).toBe(200);
    expect.soft((await health()).relayVersion, "old relay").toBe("not seen yet");
    expect.soft(await send("0" + (shipped ?? "")), "matching version").toBe(200);
    expect.soft((await (await scrape()).text()).includes('agent_core_relay_last_seen_timestamp_seconds{matches_shipped="true"}'), "numeric match").toBe(true);
    expect.soft(await send("12.34.56"), "signed version").toBe(200);
    const seenAt = (await health()).relayLastSeenAt;
    expect.soft(await send("1.2.1234567"), "ignore malformed version").toBe(200);
    expect(await send()).toBe(200);
    expect.soft(await health(), "last verified version").toMatchObject({ appVersion: shipped, relayVersion: "12.34.56", relayLastSeenAt: seenAt });
    const seconds = Date.parse(seenAt ?? "") / 1000;
    expect.soft(seconds).toBeGreaterThan(0);
    const metrics = await scrape();
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("cache-control")).toBe("no-store");
    expect(metrics.headers.get("content-type")).toContain("text/plain");
    expect(metrics.headers.get("content-type")).toContain("version=0.0.4");
    const body = await metrics.text();
    const relayMetrics = body.split("\n").filter((line) => line.startsWith("agent_core_relay_"));
    expect.soft(relayMetrics).toHaveLength(7);
    expect.soft(relayMetrics).toContain(`agent_core_relay_last_seen_timestamp_seconds{matches_shipped="false"} ${String(seconds)}`);
    for (const [source, version] of [["shipped", shipped ?? ""], ["seen", "12.34.56"]] as const) {
      const values = version.split(".");
      for (const [i, part] of ["major", "minor", "patch"].entries()) {
        expect.soft(relayMetrics).toContain(`agent_core_relay_version{source="${source}",part="${part}"} ${values[i] ?? ""}`);
      }
    }
    expect(body).toContain("agent_core_owner_lock_held 1");
    expect(body).toContain('agent_core_spend_today_nano_usd{scope="_host"} 77');
    expect(body).toContain('agent_core_model_route_available{route_id="groq/openai/gpt-oss-20b",provider="groq"} 1');
    expect(body).toMatch(/agent_core_route_calls_today\{route_id="groq\/openai\/gpt-oss-20b"\} [1-9]/);
    expect(body).not.toContain(groqKey);
    const main = await fetch(`http://127.0.0.1:${String(mainPort)}/metrics`);
    expect(main.status).toBe(404);
    await main.body?.cancel();
    const exited = new Promise<number | null>((resolve) => { live.once("exit", resolve); });
    const probe = async (): Promise<"open" | "closed"> => {
      try {
        const response = await fetch(`http://127.0.0.1:${String(metricsPort)}/metrics`, { signal: AbortSignal.timeout(250) });
        await response.body?.cancel();
        return "open";
      } catch { return "closed"; }
    };
    live.kill("SIGTERM");
    let closedWhileAlive = false;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const step = await Promise.race([
        probe().then((result) => ({ kind: "probe" as const, result })),
        exited.then(() => ({ kind: "exit" as const })),
      ]);
      if (step.kind === "exit") break;
      if (step.result === "closed") { closedWhileAlive = true; break; }
    }
    expect(await exited).toBe(0);
    expect(closedWhileAlive).toBe(true);
    expect(raw).not.toContain(groqKey);
    await withClient(async (client) => { await client.query(`drop schema if exists "${schema}" cascade`); });
  }, 90_000);
});
