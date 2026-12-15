import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The engine's start script in deploy/engine/compose.yml: in single-route mode it reads the model key from its sealed
// secret file and exports it; with a routes document or a key file it exports no key, because the engine refuses
// AGENT_CORE_MODEL_API_KEY beside either and compose.multi-route.yml does not mount it. A mounted model_api_key is
// checked in every mode, and a setting that holds only whitespace counts as unset, as the engine reads it. A regression
// either exports the key in multi-route mode, so the engine never starts, or lets a loose or linked secret file through.
// Every value is synthetic.

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const COMPOSE = join(REPO_ROOT, "deploy/engine/compose.yml");
const ENGINE_README = join(REPO_ROOT, "deploy/engine/README.md");
const MULTI_ROUTE = join(REPO_ROOT, "deploy/engine/compose.multi-route.yml");
const SETTINGS = ["TOKEN_AGENT_MODEL_ROUTES_FILE", "TOKEN_AGENT_MODEL_ROUTES", "AGENT_CORE_MODEL_API_KEY_FILE"];
const ROUTES_PATH = "/var/lib/agent-core/model-routes/model-routes.json";

const folders: string[] = [];
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });

/** The engine service's command block as the shell sees it, reading secrets from `secrets` and printing its environment. */
const startScript = (secrets: string): string => {
  const block = /^ {4}command:\n {6}- \|\n((?: {8}.*\n)+)/m.exec(readFileSync(COMPOSE, "utf8"))?.[1];
  expect(block).toBeDefined();
  return (block ?? "").replaceAll("$$", "$").replaceAll("/run/secrets", secrets).replace("exec node service/token-agent/main.ts", "env");
};

/** Writes each file then sets its mode, so the process umask cannot narrow a loose mode the test relies on. */
const secretsFolder = (files: Record<string, number>): string => {
  const folder = mkdtempSync(join(tmpdir(), "engine-compose-"));
  folders.push(folder);
  for (const [name, mode] of Object.entries(files)) {
    writeFileSync(join(folder, name), `synthetic-${name}`);
    chmodSync(join(folder, name), mode);
  }
  return folder;
};

/** Sealed db_password and relay_secret beside a model_api_key that is sealed, readable by others, or a symlink. */
const withModelKey = (key: "sealed" | "0644" | "symlink"): string => {
  if (key !== "symlink") return secretsFolder({ db_password: 0o600, relay_secret: 0o600, model_api_key: key === "sealed" ? 0o600 : 0o644 });
  const folder = secretsFolder({ db_password: 0o600, relay_secret: 0o600, real_key: 0o600 });
  symlinkSync(join(folder, "real_key"), join(folder, "model_api_key"));
  return folder;
};

const run = (folder: string, env: Record<string, string> = {}) =>
  spawnSync("sh", ["-euc", startScript(folder)], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", ...env } });

const expectRefused = (result: ReturnType<typeof run>, message: string): void => {
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(message);
  expect(result.stdout).not.toContain("AGENT_CORE_MODEL_API_KEY=");
};

const REFUSALS = [["0644", "must be mode 0400 or 0600"], ["symlink", "missing or symlink"]] as const;

/** The route the single-route key belongs to, which engine.env states (service/config.ts singleRouteModel). */
const STATED = { AGENT_CORE_MODEL_PROVIDER: "openrouter", AGENT_CORE_MODEL: "openai/gpt-6-luna" };

describe("the engine's start script", () => {
  it("exports the sealed model key in single-route mode", () => {
    const result = run(withModelKey("sealed"), STATED);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("AGENT_CORE_MODEL_API_KEY=synthetic-model_api_key\n");
  });

  it.each<Record<string, string>>([{}, { AGENT_CORE_MODEL_PROVIDER: "openrouter" }, { AGENT_CORE_MODEL: "openai/gpt-6-luna" }, { AGENT_CORE_MODEL_PROVIDER: " ", AGENT_CORE_MODEL: "\t" }])(
    "refuses in single-route mode before Node starts when engine.env does not state the key's provider and model: %j", (stated) => {
      const result = run(withModelKey("sealed"), stated);
      expectRefused(result, "model-provider-required: set AGENT_CORE_MODEL_PROVIDER and AGENT_CORE_MODEL in engine.env");
      expect(result.stdout).toBe("");
    });

  it.each(REFUSALS)("refuses a %s model key in single-route mode", (key, message) => {
    expectRefused(run(withModelKey(key)), message);
  });

  it.each(SETTINGS.flatMap((setting) => ["   ", "\t\n"].map((value) => [setting, value])))("stays in single-route mode when %s is %j", (setting, value) => {
    const sealed = run(withModelKey("sealed"), { ...STATED, [setting]: value });
    expect(sealed.status).toBe(0);
    expect(sealed.stdout).toContain("AGENT_CORE_MODEL_API_KEY=synthetic-model_api_key\n");
    expectRefused(run(withModelKey("0644"), { [setting]: value }), "must be mode 0400 or 0600");
  });

  it.each(SETTINGS.flatMap((setting) => REFUSALS.map(([key, message]) => [setting, key, message])))("refuses a mounted model key when %s is set and it is %s", (setting, key, message) => {
    expectRefused(run(withModelKey(key as "0644" | "symlink"), { [setting]: ROUTES_PATH }), message);
  });

  it.each(SETTINGS)("skips model_api_key when absent and exports none when %s is set", (setting) => {
    const result = run(secretsFolder({ db_password: 0o600, relay_secret: 0o600 }), { [setting]: ROUTES_PATH });
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("AGENT_CORE_MODEL_API_KEY=");
    expect(result.stdout).toContain("AGENT_CORE_DATABASE_PASSWORD=synthetic-db_password\n");
  });

  it.each(["db_password", "relay_secret"])("refuses a %s readable by others in multi-route mode", (name) => {
    const folder = secretsFolder({ db_password: 0o600, relay_secret: 0o600, [name]: 0o644 });
    const result = run(folder, { TOKEN_AGENT_MODEL_ROUTES_FILE: ROUTES_PATH });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be mode 0400 or 0600");
    expect(result.stdout).not.toContain("AGENT_CORE_DATABASE_PASSWORD=");
  });
});

describe("compose.multi-route.yml", () => {
  const text = readFileSync(MULTI_ROUTE, "utf8");

  it("replaces the engine's secrets with the two it still reads", () => {
    expect(text).toMatch(/^ {4}secrets: !override \[db_password, relay_secret\]$/m);
  });

  it("mounts the routes and key folders read-only and points the engine at the routes document", () => {
    expect(text).toMatch(/^ {6}- "\$\{ENGINE_ROOT:\?engine folder required\}\/model-routes:\/var\/lib\/agent-core\/model-routes:ro"$/m);
    expect(text).toMatch(/^ {6}- "\$\{ENGINE_ROOT:\?engine folder required\}\/secrets\/model-keys:\/run\/secrets\/model-keys:ro"$/m);
    expect(text).toMatch(/^ {6}TOKEN_AGENT_MODEL_ROUTES_FILE: \/var\/lib\/agent-core\/model-routes\/model-routes\.json$/m);
  });
});

describe("pre-swap self-check invocation in deploy/engine/README.md", () => {
  const preSwapScript = (secrets: string): string => {
    const readme = readFileSync(ENGINE_README, "utf8");
    const match = /docker compose -f compose\.yml run --rm --no-deps -T --entrypoint sh \\\n {2}engine -euc '\n([\s\S]+?)\n {2}'/.exec(readme);
    expect(match).not.toBeNull();
    const raw = match?.[1] ?? "";
    expect(raw).toContain("exec node service/token-agent/self-check.ts --mode=compose");
    return raw
      .replaceAll("/run/secrets", secrets)
      .replace(
        "exec node service/token-agent/self-check.ts --mode=compose",
        "printf 'SELF_CHECK_RAN=compose\\n'; env",
      );
  };

  const runPreSwap = (folder: string, env: Record<string, string> = {}) =>
    spawnSync("sh", ["-euc", preSwapScript(folder)], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", ...env },
    });

  it("overrides compose.yml entrypoint [sh, -euc] with --entrypoint sh so self-check.ts actually executes", () => {
    expect(readFileSync(COMPOSE, "utf8")).toMatch(/^ {4}entrypoint: \[sh, -euc\]$/m);
    const folder = withModelKey("sealed");
    const script = preSwapScript(folder);
    const withoutOverride = spawnSync("sh", ["-euc", "sh", "-euc", script], {
      encoding: "utf8",
      input: "",
      env: { PATH: process.env["PATH"] ?? "" },
    });
    expect(withoutOverride.status).toBe(0);
    expect(withoutOverride.stdout).not.toContain("SELF_CHECK_RAN=compose");

    const withOverride = runPreSwap(folder);
    expect(withOverride.status, withOverride.stderr).toBe(0);
    expect(withOverride.stdout).toContain("SELF_CHECK_RAN=compose\n");
    expect(withOverride.stdout).toContain("AGENT_CORE_DATABASE_PASSWORD=synthetic-db_password\n");
    expect(withOverride.stdout).toContain("AGENT_CORE_ROCKETCHAT_APP_SECRET=synthetic-relay_secret\n");
    expect(withOverride.stdout).toContain("AGENT_CORE_MODEL_API_KEY=synthetic-model_api_key\n");
  });

  it.each(REFUSALS)("refuses a %s model key in pre-swap self-check single-route mode", (key, message) => {
    const result = runPreSwap(withModelKey(key));
    expectRefused(result, message);
    expect(result.stdout).not.toContain("SELF_CHECK_RAN=compose");
  });

  it.each(SETTINGS)("stays in single-route mode on whitespace-only %s and skips absent model_api_key when set", (setting) => {
    const ws = runPreSwap(withModelKey("sealed"), { [setting]: "  \t " });
    expect(ws.status, ws.stderr).toBe(0);
    expect(ws.stdout).toContain("SELF_CHECK_RAN=compose\n");
    expect(ws.stdout).toContain("AGENT_CORE_MODEL_API_KEY=synthetic-model_api_key\n");

    const multi = runPreSwap(secretsFolder({ db_password: 0o600, relay_secret: 0o600 }), { [setting]: ROUTES_PATH });
    expect(multi.status, multi.stderr).toBe(0);
    expect(multi.stdout).toContain("SELF_CHECK_RAN=compose\n");
    expect(multi.stdout).not.toContain("AGENT_CORE_MODEL_API_KEY=");

    const looseInMulti = runPreSwap(withModelKey("0644"), { [setting]: ROUTES_PATH });
    expectRefused(looseInMulti, "must be mode 0400 or 0600");
    expect(looseInMulti.stdout).not.toContain("SELF_CHECK_RAN=compose");
  });
});
