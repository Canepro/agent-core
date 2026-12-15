import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Definition } from "../connections/listing.ts";
import { addConnector, classifyTool, dropsFileFor, emptyRegistry, readFingerprintKey, recordListing, setZone, writeDrops, writeRegistry } from "../connectors/registry.ts";
import { credentialFingerprint } from "../consumers/connector.ts";
import { seal } from "../secrets/types.ts";
import { type PgWireServer, startPgWireServer } from "../test/pg-wire.ts";
import { parseSelfCheckArgs, runSelfCheck } from "./self-check.ts";

// End-to-end boundary tests for Step 3 registry, connector zone, multi-route,
// and Page-mode parity in `self-check.ts` using real `pg.Client` over loopback.

const dirs: string[] = [];
const savedEnv = { ...process.env };
let pgWire: PgWireServer;

beforeAll(async () => {
  pgWire = await startPgWireServer({ state: { identityTeam: "default-seat", ownerRows: 1, mastraTables: ["mastra_threads", "mastra_messages"] } });
});
afterAll(async () => { await pgWire.close(); });
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, savedEnv);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "self-check-routes-")); dirs.push(dir); return dir; };
const TOOLS_OFF = "weather_get,web_search,github_read_file,github_search_issues,github_read_issue,github_search_releases,github_latest_releases,github_search_code,github_compare,github_list_dir,jira_search,jira_read_issue";

const makeAgent = (id: string, tokenFile: string, extra: Record<string, unknown> = {}) => ({
  agent: {
    agentId: id, userId: `u-${id}`, username: `${id}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] },
    behaviour: { team: "default-seat", flushMs: 2000, maxEditsPerTurn: 10 },
    ...(typeof extra["status"] === "string" ? { status: extra["status"] } : {}),
  },
  tokenFile,
  ...(extra["profile"] === undefined ? {} : { profile: extra["profile"] }),
  ...(extra["memoryRetentionDays"] === undefined ? {} : { memoryRetentionDays: extra["memoryRetentionDays"] }),
});

function setupEnv(dir: string, overrides: Record<string, string | undefined> = {}) {
  const skillsDir = join(dir, "skills-root");
  mkdirSync(join(skillsDir, "skills", "guide-research"), { recursive: true });
  writeFileSync(join(skillsDir, "pin.json"), JSON.stringify({ repository: "synthetic/skills", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", skills: ["guide-research"] }));
  writeFileSync(join(skillsDir, "skills", "guide-research", "SKILL.md"), "---\nname: guide-research\ndescription: Synthetic skill\n---\nBody\n");
  const relayFile = join(dir, "relay.secret");
  const tokenFile = join(dir, "bot.token");
  const regFile = join(dir, "registry.json");
  writeFileSync(relayFile, "synthetic-relay-secret-0002\n", { mode: 0o600 });
  writeFileSync(tokenFile, "synthetic-bot-token-0002\n", { mode: 0o600 });
  writeFileSync(regFile, JSON.stringify({ version: 1, agents: [makeAgent("seat-a", tokenFile)] }), { mode: 0o600 });

  const base: Record<string, string> = {
    AGENT_CORE_TEAM: "default-seat",
    AGENT_CORE_TOOLS_OFF: TOOLS_OFF,
    AGENT_CORE_SKILLS_DIR: skillsDir,
    AGENT_CORE_DATABASE_URL: pgWire.url,
    AGENT_CORE_MODEL: "openrouter/anthropic/claude-sonnet-4",
    AGENT_CORE_OPENROUTER_API_KEY: "synthetic-openrouter-main-value-0002",
    AGENT_CORE_OPENROUTER_DATA_COLLECTION: "deny",
    AGENT_CORE_OPENROUTER_ZDR: "false",
    AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-secret-0002",
    AGENT_CORE_ROCKETCHAT_APP_URL: "https://rc.example.invalid/app",
    TOKEN_AGENT_RC_URL: "https://rc.example.invalid",
    TOKEN_AGENT_RELAY_SECRET_FILE: relayFile,
    TOKEN_AGENT_REGISTRY: regFile,
  };
  for (const key of Object.keys(process.env)) if (key.startsWith("AGENT_CORE_") || key.startsWith("TOKEN_AGENT_")) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, base);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  return { tokenFile };
}

describe("self-check registry, connector zones, multi-route, and Page-mode parity", () => {
  it("enforces R3-P3-3 single-route disabled specRefusal and static connector zones with zero .drops.json writes", async () => {
    const dir = scratch();
    const { tokenFile } = setupEnv(dir);
    const badSingleReg = join(dir, "bad-single.json");
    writeFileSync(badSingleReg, JSON.stringify({ version: 1, agents: [makeAgent("seat-dis", tokenFile, { status: "disabled", profile: { model: { provider: "openai", id: "gpt-4o" } } })] }));
    setupEnv(dir, { TOKEN_AGENT_REGISTRY: badSingleReg });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[2])
      .toMatchObject({ name: "registry-and-routes", status: "fail", reason: "agent-spec-refused" });

    const def: Definition = { name: "lookup", description: "Read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { q: { type: "string", maxLength: 16 } } } };
    const connFile = join(dir, "connectors.json");
    const cKey = readFingerprintKey(connFile, true);
    writeFileSync(join(dir, "crm-secret"), "synthetic-crm-secret-0001\n", { mode: 0o600 });
    let cReg = addConnector(emptyRegistry, { name: "crm", url: "https://mcp.example.invalid/mcp", auth: "bearer", secret: "file:crm-secret" });
    cReg = recordListing(cReg, "crm", [def]).registry;
    cReg = classifyTool(cReg, "crm", "lookup", "free-read", "ops.admin");
    cReg = setZone(cReg, { name: "strict", connectors: ["crm"], groups: [], publicTools: false, memory: false });
    const c0 = cReg.connectors[0]!;
    cReg = { ...cReg, connectors: [{ ...c0, fingerprint: credentialFingerprint(cKey, c0.registrationId, { token: seal("synthetic-crm-secret-0001") }) }] };
    writeRegistry(connFile, cReg, "absent");
    const dropsPath = dropsFileFor(connFile);
    writeDrops(dropsPath, { drops: [{ connector: "old", tool: "x", digest: "b".repeat(64) }], credentialInvalidations: [] });
    const dropsBefore = readFileSync(dropsPath, "utf8");

    const connRegBadMem = join(dir, "conn-bad-mem.json");
    writeFileSync(connRegBadMem, JSON.stringify({ version: 1, agents: [makeAgent("seat-c", tokenFile, { profile: { tools: ["connection_crm_lookup"] }, memoryRetentionDays: 5 })] }));
    setupEnv(dir, { TOKEN_AGENT_REGISTRY: connRegBadMem, TOKEN_AGENT_CONNECTORS_FILE: connFile, TOKEN_AGENT_CONNECTOR_SECRETS_DIR: dir });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[2]).toMatchObject({ status: "fail", reason: "agent-spec-refused" });

    const connRegBadZone = join(dir, "conn-bad-zone.json");
    writeFileSync(connRegBadZone, JSON.stringify({ version: 1, agents: [makeAgent("seat-c", tokenFile, { profile: { tools: ["connection_crm_lookup", "docs_search"] }, memoryRetentionDays: 0 })] }));
    setupEnv(dir, { TOKEN_AGENT_REGISTRY: connRegBadZone, TOKEN_AGENT_CONNECTORS_FILE: connFile, TOKEN_AGENT_CONNECTOR_SECRETS_DIR: dir });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[2]).toMatchObject({ status: "fail", reason: "agent-spec-refused" });

    const connRegOk = join(dir, "conn-ok.json");
    writeFileSync(connRegOk, JSON.stringify({ version: 1, agents: [makeAgent("seat-c", tokenFile, { profile: { tools: ["connection_crm_lookup"] }, memoryRetentionDays: 0 })] }));
    setupEnv(dir, { TOKEN_AGENT_REGISTRY: connRegOk, TOKEN_AGENT_CONNECTORS_FILE: connFile, TOKEN_AGENT_CONNECTOR_SECRETS_DIR: dir });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).exitCode).toBe(0);
    expect(readFileSync(dropsPath, "utf8")).toBe(dropsBefore);
  });

  // The start's own rule for the file (model.ts startFile): with the admin layer on, a file listing no agent is a fresh
  // install waiting for its first admin agent, so a pre-swap check that failed it would block that install's upgrades.
  it("passes the registry step for a file listing no agent with the admin layer on, and fails it with the layer off", async () => {
    const dir = scratch();
    setupEnv(dir);
    const empty = join(dir, "empty.json");
    writeFileSync(empty, JSON.stringify({ version: 1, agents: [] }), { mode: 0o600 });
    const secret = (name: string, text: string): string => { writeFileSync(join(dir, name), text, { mode: 0o600 }); return join(dir, name); };
    const admin = { TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_PORT: "18091", TOKEN_AGENT_ADMIN_TOKEN_FILE: secret("admin.token", "synthetic-admin-operator-token-0002-abcdef"), TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: secret("fingerprint.key", "a".repeat(64)) };
    for (const [env, status] of [[{}, "fail"], [admin, "ok"]] as const) {
      setupEnv(dir, { ...env, TOKEN_AGENT_REGISTRY: empty });
      const run = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
      expect(run.report.checks.find((check) => check.name === "registry-and-routes")).toMatchObject({ status });
    }
  });

  it("enforces all three Page-mode cases and static multi-route degradation vs --strict-routes", async () => {
    const dir = scratch();
    const { tokenFile } = setupEnv(dir);
    const k1 = join(dir, "route1.key");
    writeFileSync(k1, "synthetic-openrouter-route-value-0001\n", { mode: 0o600 });
    const routesFile = join(dir, "routes.json");
    writeFileSync(routesFile, JSON.stringify({
      version: 1,
      routes: [
        { id: "openrouter/model-a", provider: "openrouter", modelId: "model-a", class: "priced", apiKeyFile: k1, dailyCapUsd: "5", prices: { input: "1", cachedInput: "0", output: "2" }, dataPolicy: { dataCollection: "deny", zdr: false }, enabled: true },
        { id: "openrouter/model-b", provider: "openrouter", modelId: "model-b", class: "priced", apiKeyFile: k1, dailyCapUsd: "5", prices: { input: "1", cachedInput: "0", output: "2" }, dataPolicy: { dataCollection: "deny", zdr: false }, enabled: false },
      ],
    }));
    const pageTok = join(dir, "page2.token");
    writeFileSync(pageTok, "synthetic-page-token-0002\n", { mode: 0o600 });
    const claimKey = join(dir, "claim2.pem");
    writeFileSync(claimKey, generateKeyPairSync("rsa", { modulusLength: 3072 }).privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const claimsDir = join(dir, "claims2");
    mkdirSync(claimsDir, { mode: 0o700 });
    const multiEnv = {
      AGENT_CORE_MODEL: undefined, AGENT_CORE_OPENROUTER_API_KEY: undefined, AGENT_CORE_OPENROUTER_DATA_COLLECTION: undefined, AGENT_CORE_OPENROUTER_ZDR: undefined,
      TOKEN_AGENT_MODEL_ROUTES_FILE: routesFile,
    };
    const pageEnv = { TOKEN_AGENT_PAGE_URL: "https://rc.example.invalid", TOKEN_AGENT_PAGE_ENGINE_ID: "eng-1", TOKEN_AGENT_PAGE_WORKSPACE_ID: "ws-1", TOKEN_AGENT_PAGE_TOKEN_FILE: pageTok };

    // (a) Page mode `{ agents: [], host: { dailyBudgetUsd: "5" } }` WITH TOKEN_AGENT_CLAIMED_TOKENS_DIR -> exit 0.
    const emptyClaimReg = join(dir, "empty-claim.json");
    writeFileSync(emptyClaimReg, JSON.stringify({ version: 1, host: { dailyBudgetUsd: "5" }, agents: [] }));
    setupEnv(dir, { ...multiEnv, ...pageEnv, TOKEN_AGENT_REGISTRY: emptyClaimReg, TOKEN_AGENT_CLAIMED_TOKENS_DIR: claimsDir, TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE: claimKey });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).exitCode).toBe(0);

    // (b) Page mode `{ agents: [] }` WITHOUT TOKEN_AGENT_CLAIMED_TOKENS_DIR -> exit 2.
    const emptyNoClaimReg = join(dir, "empty-noclaim.json");
    writeFileSync(emptyNoClaimReg, JSON.stringify({ version: 1, agents: [] }));
    setupEnv(dir, { ...multiEnv, ...pageEnv, TOKEN_AGENT_REGISTRY: emptyNoClaimReg });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).exitCode).toBe(2);

    // (c) Multi-Route + Page Mode with valid profile-less static place binding -> exit 0.
    const placeOnlyReg = join(dir, "page-place-only.json");
    writeFileSync(placeOnlyReg, JSON.stringify({ version: 1, agents: [makeAgent("seat-place", tokenFile)] }));
    setupEnv(dir, { ...multiEnv, ...pageEnv, TOKEN_AGENT_REGISTRY: placeOnlyReg });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).exitCode).toBe(0);

    const mixedReg = join(dir, "mixed-routes.json");
    writeFileSync(mixedReg, JSON.stringify({ version: 1, agents: [makeAgent("seat-1", tokenFile, { profile: { model: { provider: "openrouter", id: "model-a" } } }), makeAgent("seat-2", tokenFile, { profile: { model: { provider: "openrouter", id: "model-b" } } })] }));
    setupEnv(dir, { ...multiEnv, TOKEN_AGENT_REGISTRY: mixedReg });
    const degradedMulti = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(degradedMulti.exitCode).toBe(0);
    expect(degradedMulti.report.checks[2]).toMatchObject({ status: "degraded", reason: "agent-route-unavailable", counts: { runnableAgents: 1, routeRefusedAgents: 1 } });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network", "--strict-routes"]))).exitCode).toBe(2);

    const allRefusedReg = join(dir, "all-refused-routes.json");
    writeFileSync(allRefusedReg, JSON.stringify({ version: 1, agents: [makeAgent("seat-2", tokenFile, { profile: { model: { provider: "openrouter", id: "model-b" } } })] }));
    setupEnv(dir, { ...multiEnv, TOKEN_AGENT_REGISTRY: allRefusedReg });
    const zeroRunnable = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(zeroRunnable.exitCode).toBe(2);
    expect(zeroRunnable.report.checks[2]).toMatchObject({ status: "fail", reason: "agent-route-unavailable", counts: { runnableAgents: 0, routeRefusedAgents: 1 } });
  });

  it("refuses a route whose provider or model id holds a configured model key, as the start does, never printing the key", async () => {
    const dir = scratch();
    const routesCheck = async () => (await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report;
    // One route whose model id is its own key, of no known shape.
    const own = "synthetic-openrouter-main-value-0002";
    setupEnv(dir, { AGENT_CORE_MODEL: own });
    const single = await routesCheck();
    expect(single.checks.find((check) => check.name === "registry-and-routes")).toMatchObject({ status: "fail", errorClass: "ModelRouteRefusal", errorCode: "model-route-key-shaped", settings: ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"] });
    expect(JSON.stringify(single)).not.toContain(own);
    // A routes document: route A's key, read, pasted as route B's model id; B's own key file is not there.
    const { tokenFile } = setupEnv(dir);
    const value = "synthetic-openrouter-route-value-0003";
    const k1 = join(dir, "route1.key");
    writeFileSync(k1, `${value}\n`, { mode: 0o600 });
    const routeA = { id: "openrouter/model-a", provider: "openrouter", modelId: "model-a", class: "priced", apiKeyFile: k1, dailyCapUsd: "5", prices: { input: "1", cachedInput: "0", output: "2" }, dataPolicy: { dataCollection: "deny", zdr: false } };
    const routesFile = join(dir, "routes.json");
    writeFileSync(routesFile, JSON.stringify({ version: 1, routes: [routeA, { ...routeA, id: `openrouter/${value}`, modelId: value, apiKeyFile: join(dir, "missing.key") }] }));
    const reg = join(dir, "routes-reg.json");
    writeFileSync(reg, JSON.stringify({ version: 1, agents: [makeAgent("seat-1", tokenFile, { profile: { model: { provider: "openrouter", id: "model-a" } } })] }));
    setupEnv(dir, { AGENT_CORE_MODEL: undefined, AGENT_CORE_OPENROUTER_API_KEY: undefined, AGENT_CORE_OPENROUTER_DATA_COLLECTION: undefined, AGENT_CORE_OPENROUTER_ZDR: undefined, TOKEN_AGENT_MODEL_ROUTES_FILE: routesFile, TOKEN_AGENT_REGISTRY: reg });
    const multi = await routesCheck();
    expect(multi.checks.find((check) => check.name === "registry-and-routes")).toMatchObject({ status: "fail", errorClass: "ModelRouteRefusal", errorCode: "model-route-key-shaped", settings: ["TOKEN_AGENT_MODEL_ROUTES_FILE"] });
    expect(JSON.stringify(multi)).not.toContain(value);
  });

  it("refuses a route whose model id holds the host's web search key, as the start does, never printing it", async () => {
    const dir = scratch();
    // A Tavily key of no known shape as the single route's model id.
    const value = "synthetic-tavily-search-value-0004";
    setupEnv(dir, {
      AGENT_CORE_MODEL: value,
      AGENT_CORE_WEB_PROVIDER: "tavily", AGENT_CORE_WEB_TAVILY_API_KEY: value, AGENT_CORE_WEB_DATA_POLICY: "provider-attested",
      AGENT_CORE_WEB_CAP_FILE: join(dir, "web-search-cap.json"), AGENT_CORE_WEB_PRICE_USD: "0",
    });
    const result = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(result.report.checks.find((check) => check.name === "config")).toMatchObject({ status: "ok" });
    expect(result.report.checks.find((check) => check.name === "registry-and-routes")).toMatchObject({ status: "fail", errorClass: "ModelRouteRefusal", errorCode: "model-route-key-shaped", settings: ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"] });
    expect(JSON.stringify(result.report)).not.toContain(value);
  });
});
