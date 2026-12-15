import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type PgWireServer, startPgWireServer } from "../test/pg-wire.ts";
import { schemaTagOf } from "./self-check-db.ts";
import { parseSelfCheckArgs, runSelfCheck, runSelfCheckCli } from "./self-check.ts";

// End-to-end boundary tests for `self-check.ts` using real `pg.Client` over a
// loopback Postgres wire server: CLI flags, config/port validation, malformed
// DB URL secret redaction, and `--skip-mounts` + sibling `tokenFile` custody.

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
  vi.restoreAllMocks();
});

const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "self-check-")); dirs.push(dir); return dir; };
const TOOLS_OFF = "weather_get,web_search,github_read_file,github_search_issues,github_read_issue,github_search_releases,github_latest_releases,github_search_code,github_compare,github_list_dir,jira_search,jira_read_issue";
const CANARY_SECRET = "synthetic-relay-canary-value-0001";

const makeAgent = (id: string, tokenFile: string, extra: Record<string, unknown> = {}) => ({
  agent: {
    agentId: id, userId: `u-${id}`, username: `${id}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] },
    behaviour: { team: "default-seat", flushMs: 2000, maxEditsPerTurn: 10 },
  },
  tokenFile,
  ...(extra["profile"] === undefined ? {} : { profile: extra["profile"] }),
});

function setupEnv(dir: string, overrides: Record<string, string | undefined> = {}) {
  const skillsDir = join(dir, "skills-root");
  mkdirSync(join(skillsDir, "skills", "guide-research"), { recursive: true });
  writeFileSync(join(skillsDir, "pin.json"), JSON.stringify({ repository: "synthetic/skills", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", skills: ["guide-research"] }));
  writeFileSync(join(skillsDir, "skills", "guide-research", "SKILL.md"), "---\nname: guide-research\ndescription: Synthetic skill\n---\nBody\n");
  const relayFile = join(dir, "relay.secret");
  const tokenFile = join(dir, "bot.token");
  const regFile = join(dir, "registry.json");
  writeFileSync(relayFile, CANARY_SECRET + "\n", { mode: 0o600 });
  writeFileSync(tokenFile, "synthetic-bot-token-0001\n", { mode: 0o600 });
  writeFileSync(regFile, JSON.stringify({ version: 1, agents: [makeAgent("seat-a", tokenFile)] }), { mode: 0o600 });

  const base: Record<string, string> = {
    AGENT_CORE_TEAM: "default-seat",
    AGENT_CORE_TOOLS_OFF: TOOLS_OFF,
    AGENT_CORE_SKILLS_DIR: skillsDir,
    AGENT_CORE_DATABASE_URL: pgWire.url,
    AGENT_CORE_MODEL: "openrouter/anthropic/claude-sonnet-4",
    AGENT_CORE_OPENROUTER_API_KEY: "synthetic-openrouter-main-value-0001",
    AGENT_CORE_OPENROUTER_DATA_COLLECTION: "deny",
    AGENT_CORE_OPENROUTER_ZDR: "false",
    AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-secret-0001",
    AGENT_CORE_ROCKETCHAT_APP_URL: "https://rc.example.invalid/app",
    TOKEN_AGENT_RC_URL: "https://rc.example.invalid",
    TOKEN_AGENT_RELAY_SECRET_FILE: relayFile,
    TOKEN_AGENT_REGISTRY: regFile,
    TOKEN_AGENT_SCHEMA: "secret_custom_schema",
  };
  for (const key of Object.keys(process.env)) if (key.startsWith("AGENT_CORE_") || key.startsWith("TOKEN_AGENT_")) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, base);
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) Reflect.deleteProperty(process.env, k);
    else process.env[k] = v;
  }
  return { skillsDir, relayFile, tokenFile, regFile };
}

describe("CLI parsing", () => {
  it("validates flags, defaults, and --expect-restore-fence restrictions", () => {
    expect(parseSelfCheckArgs([])).toMatchObject({ mode: "compose", skipMounts: false, timeoutMs: 15_000 });
    expect(parseSelfCheckArgs(["--mode=pre-cutover"])).toMatchObject({ mode: "pre-cutover", skipMounts: true });
    const id = "9f2a1d80-6b4e-4c11-9a22-4d3e2f1a8c01";
    expect(parseSelfCheckArgs(["--mode=post-restore", `--expect-restore-fence=${id}`, "--timeout-ms=2000"])).toMatchObject({ mode: "post-restore", expectRestoreFence: id, timeoutMs: 2000 });
    expect(() => parseSelfCheckArgs([`--expect-restore-fence=${id}`])).toThrow();
    expect(() => parseSelfCheckArgs(["--mode=pre-cutover", `--expect-restore-fence=${id}`])).toThrow();
    expect(() => parseSelfCheckArgs(["--mode=post-restore", "--expect-restore-fence=not-a-uuid"])).toThrow();
    expect(parseSelfCheckArgs(["--expect-started"])).toMatchObject({ mode: "compose", expectStarted: true });
    expect(() => parseSelfCheckArgs(["--expect-started", "--allow-fresh-db"])).toThrow();
    expect(() => parseSelfCheckArgs(["--timeout-ms=1999"])).toThrow();
    expect(() => parseSelfCheckArgs(["--timeout-ms=60001"])).toThrow();
  });
});

describe("runSelfCheck end-to-end boundaries", () => {
  it("passes preflight with a selected skill that needs a missing runner", async () => {
    const { skillsDir, tokenFile, regFile } = setupEnv(scratch());
    const skills = { commit: "a".repeat(40), ids: readdirSync(join(skillsDir, "skills")) };
    writeFileSync(join(skillsDir, "pin.json"), JSON.stringify({ repository: "synthetic/skills", commit: skills.commit, skills: skills.ids }));
    writeFileSync(join(skillsDir, "skills-needs.json"), JSON.stringify(Object.fromEntries(skills.ids.map((id) => [id, { needs: ["commands"] }]))));
    writeFileSync(regFile, JSON.stringify({ version: 1, agents: [makeAgent("seat-a", tokenFile, { profile: { tools: [], skills } })] }));
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks.find((check) => check.name === "registry-and-routes")?.status).toBe("ok");
  });

  it("redacts schema/secrets and malformed DB URLs, and validates ports and omitted main.ts settings", async () => {
    const dir = scratch();
    setupEnv(dir);
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => { lines.push(String(msg)); });
    const code = await runSelfCheckCli(["--mode=pre-cutover", "--skip-network"]);
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("secret_custom_schema");
    expect(lines[0]).not.toContain(CANARY_SECRET);
    expect(JSON.parse(lines[0]!) as Record<string, unknown>).toMatchObject({ event: "token-agent-self-check", ok: true, mode: "pre-cutover", schemaTag: schemaTagOf("secret_custom_schema") });

    // Malformed AGENT_CORE_DATABASE_URL with canary password must resolve exit 1 with zero canary on stdout or stderr.
    const dbCanary = "canary-db-secret-0001";
    setupEnv(dir, { AGENT_CORE_DATABASE_URL: `postgres://agent_core:${dbCanary}%zz@[bad:5432/agent_core` });
    const badLines: string[] = [];
    const errText: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg: unknown) => { badLines.push(String(msg)); });
    vi.spyOn(console, "error").mockImplementation((msg: unknown) => { errText.push(String(msg)); });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { errText.push(String(chunk)); return true; });
    const badUrlCode = await runSelfCheckCli(["--mode=pre-cutover", "--skip-network"]);
    stderrSpy.mockRestore();
    expect(badUrlCode).toBe(1);
    expect(badLines).toHaveLength(1);
    expect(badLines[0]).not.toContain(dbCanary);
    expect(errText.join("")).not.toContain(dbCanary);
    expect(JSON.parse(badLines[0]!) as Record<string, unknown>).toMatchObject({ event: "token-agent-self-check", ok: false });

    setupEnv(dir, { TOKEN_AGENT_PORT: "8090/tcp" });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[0])
      .toMatchObject({ name: "config", status: "fail", reason: "setting-invalid", setting: "TOKEN_AGENT_PORT" });

    setupEnv(dir, { TOKEN_AGENT_PORT: "70000" });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[0])
      .toMatchObject({ name: "config", status: "fail", setting: "TOKEN_AGENT_PORT" });

    setupEnv(dir, { AGENT_CORE_DATABASE_URL: undefined, AGENT_CORE_DATABASE_HOST: "127.0.0.1", AGENT_CORE_DATABASE_PORT: "0", AGENT_CORE_DATABASE_USER: "u", AGENT_CORE_DATABASE_PASSWORD: "p", AGENT_CORE_DATABASE_NAME: "d" });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[0])
      .toMatchObject({ name: "config", status: "fail", setting: "AGENT_CORE_DATABASE_PORT" });

    setupEnv(dir, { TOKEN_AGENT_ROOM_VERIFIED_VERSIONS: "bad-ver" });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[0])
      .toMatchObject({ name: "config", status: "fail", setting: "TOKEN_AGENT_ROOM_VERIFIED_VERSIONS" });

    setupEnv(dir, { TOKEN_AGENT_ADMIN_MODE: "postgres" });
    const badAdminMode = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(badAdminMode.exitCode).toBe(2);
    expect(badAdminMode.report.checks[0]).toMatchObject({ name: "config", status: "fail", reason: "setting-invalid", setting: "TOKEN_AGENT_ADMIN_MODE" });

    setupEnv(dir, { TOKEN_AGENT_PAGE_REPORT_MS: "50" });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report.checks[0])
      .toMatchObject({ name: "config", status: "fail", setting: "TOKEN_AGENT_PAGE_REPORT_MS" });

    // Before the swap: a model key whose route does not state its provider and model names the fixed code and both
    // missing settings, never the key.
    const unstatedKey = "synthetic-unstated-model-value-0002";
    setupEnv(dir, { AGENT_CORE_OPENROUTER_API_KEY: undefined, AGENT_CORE_MODEL: undefined, AGENT_CORE_MODEL_API_KEY: unstatedKey });
    const unstated = (await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).report;
    expect(unstated.checks[0]).toMatchObject({ name: "config", status: "fail", reason: "setting-invalid", setting: "AGENT_CORE_MODEL_PROVIDER", errorClass: "ModelProviderRequired", errorCode: "model-provider-required", settings: ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL"] });
    expect(JSON.stringify(unstated)).not.toContain(unstatedKey);

    const { skillsDir } = setupEnv(dir);
    // The source decides what is served, so its pin needs only to match the skills it holds.
    writeFileSync(join(skillsDir, "pin.json"), JSON.stringify({ repository: "synthetic/skills", commit: "0".repeat(40), skills: ["guide-research", "rocketchat-not-copied"] }));
    const badPin = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(badPin.exitCode).toBe(2);
    expect(badPin.report.checks[0]).toMatchObject({ name: "config", status: "fail", reason: "skills-pin-mismatch" });
  });

  it("preserves filesEnabled, sibling path.relative token custody, and spend-unpriced checks under --skip-mounts", async () => {
    const dir = scratch();
    const claimsDir = join(dir, "claimed");
    const siblingDir = join(dir, "claimed-extra");
    mkdirSync(claimsDir, { mode: 0o700 });
    mkdirSync(siblingDir, { mode: 0o700 });
    const siblingToken = join(siblingDir, "bot.token");
    writeFileSync(siblingToken, "synthetic-open-token-0001\n", { mode: 0o644 });
    chmodSync(siblingToken, 0o644);
    const claimKeyFile = join(dir, "claim.pem");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 3072 });
    writeFileSync(claimKeyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    const pageToken = join(dir, "page.token");
    writeFileSync(pageToken, "synthetic-page-token-0001\n", { mode: 0o600 });
    const regFile = join(dir, "reg-files.json");
    writeFileSync(regFile, JSON.stringify({ version: 1, host: { dailyBudgetUsd: "5" }, agents: [makeAgent("seat-w", siblingToken, { profile: { tools: ["docs_search", "workspace_files"] } })] }));

    setupEnv(dir, {
      TOKEN_AGENT_REGISTRY: regFile, TOKEN_AGENT_WORKSPACE_ROOT: join(dir, "nonexistent-pvc-mount"),
      TOKEN_AGENT_RELAY_UPDATE_URL: "https://rc.example.invalid/update", TOKEN_AGENT_RELAY_APP_ID: "relay-app-1",
      TOKEN_AGENT_PAGE_URL: "https://rc.example.invalid", TOKEN_AGENT_PAGE_ENGINE_ID: "eng-1",
      TOKEN_AGENT_PAGE_WORKSPACE_ID: "ws-1", TOKEN_AGENT_PAGE_TOKEN_FILE: pageToken,
      TOKEN_AGENT_CLAIMED_TOKENS_DIR: claimsDir, TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE: claimKeyFile,
    });
    const badSib = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(badSib.exitCode).toBe(2);
    expect(badSib.report.checks[1]).toMatchObject({ name: "secrets", status: "fail", reason: "secret-file-open" });

    chmodSync(siblingToken, 0o600);
    const unpriced = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(unpriced.exitCode).toBe(2);
    expect(unpriced.report.checks[2]).toMatchObject({ status: "fail", reason: "token-agent-spend-unpriced" });
    process.env["AGENT_CORE_USAGE_CURRENCY"] = "USD";
    process.env["AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION"] = "1";
    process.env["AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION"] = "0";
    process.env["AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION"] = "2";
    const okSkip = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(okSkip.exitCode).toBe(0);
    expect(okSkip.report.checks.find((c) => c.name === "mounts")).toMatchObject({ status: "skipped", reason: "skip-mounts" });

    const staticWsReg = join(dir, "static-ws.json");
    writeFileSync(staticWsReg, JSON.stringify({ version: 1, agents: [makeAgent("seat-ws", siblingToken, { profile: { tools: ["docs_search", "workspace_files"] } })] }));
    setupEnv(dir, {
      TOKEN_AGENT_REGISTRY: staticWsReg, TOKEN_AGENT_WORKSPACE_ROOT: join(dir, "nonexistent-pvc-mount"),
      TOKEN_AGENT_RELAY_UPDATE_URL: "https://rc.example.invalid/update", TOKEN_AGENT_RELAY_APP_ID: "relay-app-1",
    });
    expect((await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]))).exitCode).toBe(0);

    // With commands on, the release check before cutover reads the runner's secret but never asks a runner: on
    // Kubernetes the runner rolls after the engine, and none exists yet on a first install.
    const sandboxSecret = join(dir, "sandbox.secret");
    writeFileSync(sandboxSecret, `${"s".repeat(40)}\n`, { mode: 0o600 });
    setupEnv(dir, {
      TOKEN_AGENT_WORKSPACE_ROOT: join(dir, "nonexistent-pvc-mount"),
      TOKEN_AGENT_RELAY_UPDATE_URL: "https://rc.example.invalid/update", TOKEN_AGENT_RELAY_APP_ID: "relay-app-1",
      TOKEN_AGENT_SANDBOX_URL: "http://127.0.0.1:9", TOKEN_AGENT_SANDBOX_SECRET_FILE: sandboxSecret, TOKEN_AGENT_SANDBOX_IO_MODE: "pvc",
    });
    const preCutover = await runSelfCheck(parseSelfCheckArgs(["--mode=pre-cutover", "--skip-network"]));
    expect(preCutover.report.checks.find((c) => c.name === "sandbox-runner")).toMatchObject({ status: "skipped", reason: "pre-cutover" });
    expect(preCutover.exitCode).toBe(0);
    const compose = await runSelfCheck(parseSelfCheckArgs(["--skip-network", "--skip-mounts"]));
    expect(compose.report.checks.find((c) => c.name === "sandbox-runner")).toMatchObject({ status: "skipped", reason: "skip-network" });
  });
});
