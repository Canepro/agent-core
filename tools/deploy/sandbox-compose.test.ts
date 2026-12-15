import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { internetCeiling, readRunnerConfig } from "../../service/sandbox-runner/admission.ts";
import { readEgressSettings, upstreamNetwork } from "../../service/sandbox-runner/egress-network.ts";
import { commandSettings, workspaceSettings } from "../../service/workspace/config.ts";

// Rendered-Compose proof of deploy/engine/compose.sandbox.yml layered on compose.yml and replayable installer
// lifecycle proof for deploy/engine/sandbox-prepare.sh (ADR 0071, ADR 0081 section 10): one
// SANDBOX_INTERNET_MAX drives both services (default none, overriding any conflicting engine.env value), offline
// installs need no egress image or proxy, TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE from engine.env survives into engine,
// SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION stays gvisor without silent downgrade, no Compose service or unattached
// Compose network declares agent-core-egress-upstream, and sandbox-prepare.sh owns online opt-in validation
// (digest-pinned egress image, mandatory public IPv4 resolvers and deny CIDRs, fail-closed preflight without partial
// installs, no silent isolation downgrade or opt-in on upgrade, old offline release detection in doctor, and shared
// upstream network lifecycle untouched on --remove). Values are synthetic.

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const COMPOSE = join(REPO_ROOT, "deploy/engine/compose.yml");
const SANDBOX_COMPOSE = join(REPO_ROOT, "deploy/engine/compose.sandbox.yml");
const SANDBOX_PREPARE = join(REPO_ROOT, "deploy/engine/sandbox-prepare.sh");
const BOX_DIGEST = `sha256:${"a".repeat(64)}`;
const BROWSER_DIGEST = `sha256:${"b".repeat(64)}`;
const EGRESS_DIGEST = `sha256:${"c".repeat(64)}`;
const ENGINE_DIGEST = `registry.invalid/agent-core@sha256:${"d".repeat(64)}`;
const RELAY_ENV = { TOKEN_AGENT_RELAY_UPDATE_URL: "http://127.0.0.1:3000/update", TOKEN_AGENT_RELAY_APP_ID: "synthetic-app" };

interface RenderedVolume {
  type?: string;
  source?: string;
  target?: string;
  read_only?: boolean;
}

interface RenderedService {
  environment?: Record<string, string | null>;
  network_mode?: string;
  networks?: Record<string, unknown>;
  volumes?: RenderedVolume[];
}

interface RenderedNetwork {
  name?: string;
}

interface FakeDockerNetwork {
  Id: string;
  Name: string;
  Driver: string;
  Internal: boolean;
  EnableIPv6: boolean;
  Options: Record<string, string> | null;
  IPAM: { Config: { Subnet: string }[] } | null;
}

interface FakeDockerState {
  networks: FakeDockerNetwork[];
  calls: string[][];
}

interface RenderedCompose {
  services: Record<string, RenderedService>;
  networks?: Record<string, RenderedNetwork>;
}

interface Fixture {
  engineRoot: string;
  workspaceRoot: string;
  secretFile: string;
  approvedSitesFile: string;
  rendered: RenderedCompose;
}

const folders: string[] = [];
afterEach(() => { for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true }); });

function renderCompose(envOverrides: Record<string, string> = {}, engineEnvText?: string): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-compose-")));
  folders.push(dir);
  const engineRoot = join(dir, "engine-root");
  const workspaceRoot = join(dir, "workspace");
  const secretsDir = join(engineRoot, "secrets");
  const agentsDir = join(engineRoot, "agents");
  mkdirSync(secretsDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(join(engineRoot, "skills"), { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  chmodSync(workspaceRoot, 0o700);
  for (const name of ["db_bootstrap_password", "db_password", "model_api_key", "relay_secret", "sandbox_secret"]) {
    const file = join(secretsDir, name);
    writeFileSync(file, "s".repeat(40));
    chmodSync(file, 0o600);
  }
  const approvedSitesFile = join(agentsDir, "approved-sites.txt");
  writeFileSync(approvedSitesFile, "# synthetic host ceiling\n*.Example.com\ndocs.example.org.\n");
  copyFileSync(COMPOSE, join(dir, "compose.yml"));
  copyFileSync(SANDBOX_COMPOSE, join(dir, "compose.sandbox.yml"));
  writeFileSync(join(dir, "init-runtime-role.sh"), "#!/bin/sh\n");
  if (engineEnvText !== undefined) writeFileSync(join(dir, "engine.env"), engineEnvText);

  const envMap: Record<string, string> = {
    ENGINE_ROOT: engineRoot,
    ENGINE_IMAGE: ENGINE_DIGEST,
    AGENT_CORE_TEAM: "default-seat",
    TOKEN_AGENT_RC_URL: "https://chat.example.com",
    SANDBOX_WORKSPACE_ROOT: workspaceRoot,
    SANDBOX_BOX_IMAGE: BOX_DIGEST,
    DOCKER_SOCKET_GID: "999",
    ...envOverrides,
  };
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `${Object.entries(envMap).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);

  const result = spawnSync(
    "docker",
    ["compose", "--env-file", envFile, "-f", join(dir, "compose.yml"), "-f", join(dir, "compose.sandbox.yml"), "config", "--format", "json"],
    { cwd: dir, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "" } },
  );
  expect(result.status, result.stderr).toBe(0);
  return {
    engineRoot,
    workspaceRoot,
    secretFile: join(secretsDir, "sandbox_secret"),
    approvedSitesFile,
    rendered: JSON.parse(result.stdout) as RenderedCompose,
  };
}

function toEnvRecord(env: Record<string, string | null> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (value !== null) out[key] = value;
  }
  return out;
}

describe("deploy/engine/compose.sandbox.yml rendered config", () => {
  it("preserves existing offline installs, overrides conflicting engine.env ceiling to none, preserves approved-sites file, and leaves the upstream network out of Compose", () => {
    const fx = renderCompose(
      {},
      "TOKEN_AGENT_SANDBOX_INTERNET_CEILING=full\nTOKEN_AGENT_SANDBOX_HOST_CEILING_FILE=/agents/approved-sites.txt\n",
    );
    const engine = fx.rendered.services["engine"];
    const runner = fx.rendered.services["sandbox-runner"];
    const postgres = fx.rendered.services["postgres"];
    const engineEnv = toEnvRecord(engine?.environment);
    const runnerEnv = toEnvRecord(runner?.environment);

    expect(engineEnv["TOKEN_AGENT_SANDBOX_INTERNET_CEILING"]).toBe("none");
    expect(runnerEnv["SANDBOX_RUNNER_INTERNET_CEILING"]).toBe("none");
    expect(engineEnv["TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE"]).toBe("/agents/approved-sites.txt");
    expect(engine?.volumes?.some((v) => v.type === "bind" && v.source === join(fx.engineRoot, "agents") && v.target === "/agents" && v.read_only === true)).toBe(true);

    expect(runnerEnv["SANDBOX_RUNNER_ISOLATION"]).toBe("container");
    expect(runnerEnv["SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION"]).toBe("gvisor");
    expect(runnerEnv["SANDBOX_RUNNER_EGRESS_IMAGE"]).toBe("");
    expect(runner?.network_mode).toBe("none");
    expect(runner?.networks).toBeUndefined();
    expect(Object.keys(engine?.networks ?? {}).sort()).toEqual(["egress", "internal"]);
    expect(Object.keys(postgres?.networks ?? {})).toEqual(["internal"]);

    expect(Object.keys(fx.rendered.networks ?? {}).sort()).toEqual(["egress", "internal"]);
    expect(Object.values(fx.rendered.networks ?? {}).some((net) => net.name === upstreamNetwork)).toBe(false);
    expect(readFileSync(SANDBOX_COMPOSE, "utf8")).not.toMatch(/^networks:/m);

    const files = workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: fx.workspaceRoot, ...RELAY_ENV }, 30);
    const parsedEngine = commandSettings(
      {
        ...engineEnv,
        TOKEN_AGENT_SANDBOX_SECRET_FILE: fx.secretFile,
        TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE: fx.approvedSitesFile,
      },
      files,
    );
    expect(parsedEngine?.internet).toMatchObject({ mode: "none", hosts: ["*.example.com", "docs.example.org"] });
    const parsedRunner = readRunnerConfig(runnerEnv);
    expect(parsedRunner.isolation).toBe("container");
    expect(parsedRunner.browser).toBeUndefined();
    expect(readEgressSettings(runnerEnv, internetCeiling(runnerEnv))).toMatchObject({
      ceiling: "none", image: undefined, resolvers: [], denyCidrs: [], pool: "10.250.0.0/16", ports: [443], leaseMinutes: 60,
    });
  });

  it.each(["allow-list", "full"] as const)("maps explicit SANDBOX_INTERNET_MAX=%s to both services and parses egress settings", (max) => {
    const fx = renderCompose({
      SANDBOX_INTERNET_MAX: max,
      SANDBOX_EGRESS_IMAGE: EGRESS_DIGEST,
      SANDBOX_RUNNER_EGRESS_RESOLVERS: "9.9.9.9:53",
      SANDBOX_RUNNER_EGRESS_DENY_CIDRS: "none",
      SANDBOX_RUNNER_EGRESS_PORTS: "8443",
      SANDBOX_RUNNER_EGRESS_PRIVATE_ZONES: "corp.example.com",
      SANDBOX_RUNNER_EGRESS_LEASE_MINUTES: "90",
    });
    const engineEnv = toEnvRecord(fx.rendered.services["engine"]?.environment);
    const runnerEnv = toEnvRecord(fx.rendered.services["sandbox-runner"]?.environment);

    expect(engineEnv["TOKEN_AGENT_SANDBOX_INTERNET_CEILING"]).toBe(max);
    expect(runnerEnv["SANDBOX_RUNNER_INTERNET_CEILING"]).toBe(max);
    expect(fx.rendered.services["sandbox-runner"]?.network_mode).toBe("none");
    expect(fx.rendered.services["sandbox-runner"]?.networks).toBeUndefined();
    expect(Object.keys(fx.rendered.services["engine"]?.networks ?? {}).sort()).toEqual(["egress", "internal"]);
    expect(Object.keys(fx.rendered.networks ?? {}).sort()).toEqual(["egress", "internal"]);

    const files = workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: fx.workspaceRoot, ...RELAY_ENV }, 30);
    expect(commandSettings({ ...engineEnv, TOKEN_AGENT_SANDBOX_SECRET_FILE: fx.secretFile }, files)?.internet.mode).toBe(max);
    expect(internetCeiling(runnerEnv)).toBe(max);
    expect(() => readRunnerConfig(runnerEnv)).not.toThrow();

    expect(readEgressSettings(runnerEnv, max)).toMatchObject({
      ceiling: max,
      image: EGRESS_DIGEST,
      resolvers: ["9.9.9.9:53"],
      denyCidrs: [],
      ports: [443, 8443],
      privateZones: ["corp.example.com"],
      leaseMinutes: 90,
    });
  });

  it("keeps browser online isolation at gvisor on a container host unless explicitly opted in", () => {
    const defaulted = renderCompose({ SANDBOX_BROWSER_IMAGE: BROWSER_DIGEST, SANDBOX_RUNNER_ISOLATION: "container" });
    const defaultedEnv = toEnvRecord(defaulted.rendered.services["sandbox-runner"]?.environment);
    expect(readRunnerConfig(defaultedEnv).browser?.onlineIsolation).toBe("gvisor");

    const optedIn = renderCompose({
      SANDBOX_BROWSER_IMAGE: BROWSER_DIGEST,
      SANDBOX_RUNNER_ISOLATION: "container",
      SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION: "container",
    });
    const optedInEnv = toEnvRecord(optedIn.rendered.services["sandbox-runner"]?.environment);
    expect(readRunnerConfig(optedInEnv).browser?.onlineIsolation).toBe("container");
  });
});

const FAKE_DOCKER_BODY = `
const fs = require("node:fs");
const stateFile = process.env.FAKE_DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
save();

if (args[0] === "network" && args[1] === "ls") {
  for (const net of state.networks) process.stdout.write(net.Id + " " + net.Name + "\\n");
  process.exit(0);
}
if (args[0] === "network" && args[1] === "inspect") {
  let fmt = "";
  const rest = [];
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--format") { fmt = args[i + 1] ?? ""; i += 1; }
    else if (args[i] === "--") { rest.push(...args.slice(i + 1)); break; }
    else rest.push(args[i]);
  }
  const target = rest[0] ?? "";
  const matches = state.networks.filter((net) => net.Id === target || net.Name === target);
  if (matches.length !== 1) {
    process.stderr.write("Error: No such network: " + target + "\\n");
    process.exit(1);
  }
  const net = matches[0];
  const rendered = fmt
    .replaceAll("{{.Name}}", net.Name)
    .replaceAll("{{.Driver}}", net.Driver)
    .replaceAll("{{.Internal}}", String(net.Internal))
    .replaceAll("{{.EnableIPv6}}", String(net.EnableIPv6))
    .replace(/\\{\\{if \\.Options\\}\\}\\{\\{index \\.Options "([^"]+)"\\}\\}\\{\\{end\\}\\}/g, (_, key) => (net.Options ? (net.Options[key] ?? "") : ""))
    .replaceAll("{{if .IPAM}}{{range .IPAM.Config}}{{.Subnet}},{{end}}{{end}}", (net.IPAM?.Config ?? []).map((c) => c.Subnet + ",").join(""));
  if (rendered.includes("{{")) {
    process.stderr.write("unrecognized template token in format\\n");
    process.exit(1);
  }
  process.stdout.write(rendered + "\\n");
  process.exit(0);
}
if (args[0] === "network" && args[1] === "create") {
  let driver = "bridge";
  let ipv6 = false;
  let internal = false;
  const options = {};
  const rest = [];
  for (let i = 2; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--driver") { driver = args[i + 1] ?? ""; i += 1; }
    else if (arg === "--ipv6") ipv6 = true;
    else if (arg.startsWith("--ipv6=")) ipv6 = arg.slice("--ipv6=".length) === "true";
    else if (arg === "--internal") internal = true;
    else if (arg === "--opt") {
      const pair = args[i + 1] ?? "";
      const eq = pair.indexOf("=");
      if (eq > 0) options[pair.slice(0, eq)] = pair.slice(eq + 1);
      i += 1;
    } else if (arg === "--") { rest.push(...args.slice(i + 1)); break; }
    else rest.push(arg);
  }
  const name = rest[0] ?? "";
  if (state.networks.some((net) => net.Name === name)) {
    process.stderr.write("Error response from daemon: network with name " + name + " already exists\\n");
    process.exit(1);
  }
  const id = "net-" + String(state.networks.length + 1).padStart(4, "0");
  state.networks.push({
    Id: id,
    Name: name,
    Driver: driver,
    Internal: internal,
    EnableIPv6: ipv6,
    Options: options,
    IPAM: { Config: [{ Subnet: "172.29.0.0/16" }] },
  });
  save();
  process.stdout.write(id + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected docker invocation: " + args.join(" ") + "\\n");
process.exit(1);
`;

function validUpstream(overrides: Partial<FakeDockerNetwork> = {}): FakeDockerNetwork {
  return {
    Id: "net-existing-1",
    Name: upstreamNetwork,
    Driver: "bridge",
    Internal: false,
    EnableIPv6: false,
    Options: { "com.docker.network.bridge.enable_icc": "false" },
    IPAM: { Config: [{ Subnet: "172.29.0.0/16" }] },
    ...overrides,
  };
}

function upstreamScript(): string {
  const src = readFileSync(SANDBOX_PREPARE, "utf8");
  const assign = /^upstream_network=.+$/m.exec(src)?.[0];
  const dieFn = /^die\(\) .+$/m.exec(src)?.[0];
  const sayFn = /^say\(\) .+$/m.exec(src)?.[0];
  const fns = /^upstream_network_id\(\) \{[\s\S]*?^ensure_upstream_network\(\) \{[\s\S]*?^\}/m.exec(src)?.[0];
  expect(assign).toBe(`upstream_network=${upstreamNetwork}`);
  expect(dieFn).toBeDefined();
  expect(sayFn).toBeDefined();
  expect(fns).toBeDefined();
  return ["set -euo pipefail", assign ?? "", dieFn ?? "", sayFn ?? "", fns ?? ""].join("\n");
}

function createDockerHarness(initialNetworks: FakeDockerNetwork[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sandbox-prepare-net-")));
  folders.push(dir);
  const binDir = join(dir, "bin");
  mkdirSync(binDir, { recursive: true });
  const dockerPath = join(binDir, "docker");
  writeFileSync(dockerPath, `#!${process.execPath}\n${FAKE_DOCKER_BODY}`);
  chmodSync(dockerPath, 0o755);
  const stateFile = join(dir, "docker-state.json");
  writeFileSync(stateFile, JSON.stringify({ networks: initialNetworks, calls: [] }));
  const preamble = upstreamScript();
  return {
    run(command: "check_upstream_network" | "ensure_upstream_network") {
      return spawnSync("bash", ["-c", `${preamble}\n${command}\n`], {
        encoding: "utf8",
        env: {
          PATH: `${binDir}:${process.env["PATH"] ?? ""}`,
          FAKE_DOCKER_STATE: stateFile,
        },
      });
    },
    state(): FakeDockerState {
      return JSON.parse(readFileSync(stateFile, "utf8")) as FakeDockerState;
    },
  };
}

describe("deploy/engine/sandbox-prepare.sh upstream network lifecycle", () => {
  it("creates the shared IPv4-only bridge with ICC off when absent and is idempotent on re-run", () => {
    const harness = createDockerHarness([]);

    const preflight = harness.run("check_upstream_network");
    expect(preflight.status, preflight.stderr).toBe(0);
    expect(harness.state().networks).toEqual([]);

    const first = harness.run("ensure_upstream_network");
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain(`upstream network ${upstreamNetwork} created`);
    const afterFirst = harness.state();
    expect(afterFirst.networks).toHaveLength(1);
    expect(afterFirst.networks[0]).toMatchObject({
      Name: upstreamNetwork,
      Driver: "bridge",
      Internal: false,
      EnableIPv6: false,
      Options: { "com.docker.network.bridge.enable_icc": "false" },
    });
    const createCalls = afterFirst.calls.filter((call) => call[0] === "network" && call[1] === "create");
    expect(createCalls).toEqual([
      ["network", "create", "--driver", "bridge", "--ipv6=false", "--opt", "com.docker.network.bridge.enable_icc=false", "--", upstreamNetwork],
    ]);

    const second = harness.run("ensure_upstream_network");
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain(`upstream network ${upstreamNetwork} verified`);
    const afterSecond = harness.state();
    expect(afterSecond.networks).toEqual(afterFirst.networks);
    expect(afterSecond.calls.filter((call) => call[0] === "network" && call[1] === "create")).toHaveLength(1);
    expect(afterSecond.calls.some((call) => call[0] === "network" && (call[1] === "rm" || call[1] === "remove"))).toBe(false);
  });

  it("preserves a pre-existing valid shared operator network without recreating or modifying it", () => {
    const existing = validUpstream({
      Id: "operator-custom-net",
      Options: {
        "com.docker.network.bridge.enable_icc": "false",
        "com.docker.network.bridge.enable_ip_masquerade": "true",
        "com.docker.network.bridge.gateway_mode_ipv4": "nat",
      },
      IPAM: { Config: [{ Subnet: "10.244.0.0/24" }] },
    });
    const harness = createDockerHarness([existing]);

    expect(harness.run("check_upstream_network").status).toBe(0);
    const ensured = harness.run("ensure_upstream_network");
    expect(ensured.status, ensured.stderr).toBe(0);
    expect(ensured.stdout).toContain(`upstream network ${upstreamNetwork} verified`);
    const state = harness.state();
    expect(state.networks).toEqual([existing]);
    expect(state.calls.some((call) => call[0] === "network" && (call[1] === "create" || call[1] === "rm" || call[1] === "remove"))).toBe(false);
  });

  const conflicts: readonly [string, FakeDockerNetwork[], string][] = [
    ["wrong driver", [validUpstream({ Driver: "overlay" })], "expected bridge"],
    ["internal network", [validUpstream({ Internal: true })], "is internal"],
    ["IPv6 enabled", [validUpstream({ EnableIPv6: true })], "has IPv6 enabled"],
    ["ICC option missing", [validUpstream({ Options: {} })], "does not disable container-to-container traffic"],
    ["ICC enabled", [validUpstream({ Options: { "com.docker.network.bridge.enable_icc": "true" } })], "does not disable container-to-container traffic"],
    ["masquerading disabled", [validUpstream({ Options: { "com.docker.network.bridge.enable_icc": "false", "com.docker.network.bridge.enable_ip_masquerade": "false" } })], "disables IP masquerading"],
    ["isolated IPv4 gateway mode", [validUpstream({ Options: { "com.docker.network.bridge.enable_icc": "false", "com.docker.network.bridge.gateway_mode_ipv4": "isolated" } })], "IPv4 gateway mode"],
    ["missing IPv4 subnet", [validUpstream({ IPAM: { Config: [] } })], "has no IPv4 subnet"],
    ["IPv6 subnet present", [validUpstream({ IPAM: { Config: [{ Subnet: "172.29.0.0/16" }, { Subnet: "fd00::/64" }] } })], "has IPv6 subnet"],
    ["duplicate networks with same name", [validUpstream({ Id: "dup-1" }), validUpstream({ Id: "dup-2" })], "multiple Docker networks"],
  ];

  it.each(conflicts)("fails closed without modifying a conflicting existing network: %s", (label, networks, expectedMessage) => {
    const harness = createDockerHarness(networks);

    const preflight = harness.run("check_upstream_network");
    expect(preflight.status, `${label} preflight`).not.toBe(0);
    expect(preflight.stderr).toContain(expectedMessage);

    const ensured = harness.run("ensure_upstream_network");
    expect(ensured.status, `${label} ensure`).not.toBe(0);
    expect(ensured.stderr).toContain(expectedMessage);

    const state = harness.state();
    expect(state.networks).toEqual(networks);
    expect(state.calls.some((call) => call[0] === "network" && (call[1] === "create" || call[1] === "rm" || call[1] === "remove"))).toBe(false);
  });

  function extractFn(src: string, name: string): string {
    const body = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m").exec(src)?.[0];
    expect(body, `expected function ${name} in sandbox-prepare.sh`).toBeDefined();
    return body ?? "";
  }

  function extractOneLineFn(src: string, name: string): string {
    const line = new RegExp(`^${name}\\(\\) .+$`, "m").exec(src)?.[0];
    expect(line, `expected helper ${name} in sandbox-prepare.sh`).toBeDefined();
    return line ?? "";
  }

  it("defaults --internet-max to none, accepts allow-list and full, and validates mandatory resolvers and deny CIDRs", () => {
    const src = readFileSync(SANDBOX_PREPARE, "utf8");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "egress-config-")));
    folders.push(dir);
    const envPath = join(dir, ".env");

    const preamble = [
      "set -euo pipefail",
      `env_file=${JSON.stringify(envPath)}`,
      extractOneLineFn(src, "die"),
      extractOneLineFn(src, "env_get"),
      extractFn(src, "trim_ws"),
      extractFn(src, "is_public_ipv4"),
      extractFn(src, "pick_internet_max"),
      extractFn(src, "pick_egress_resolvers"),
      extractFn(src, "pick_egress_deny_cidrs"),
    ].join("\n");

    const run = (body: string, vars: Record<string, string>, envText = "") => {
      writeFileSync(envPath, envText);
      return spawnSync("bash", ["-c", `${preamble}\n${body}`], {
        env: { PATH: "/usr/bin:/bin", ...vars },
        encoding: "utf8",
      });
    };

    expect(run("pick_internet_max", { internet_max: "" })).toMatchObject({ status: 0, stdout: "none\n" });
    expect(run("pick_internet_max", { internet_max: "allow-list" })).toMatchObject({ status: 0, stdout: "allow-list\n" });
    expect(run("pick_internet_max", { internet_max: "full" })).toMatchObject({ status: 0, stdout: "full\n" });
    expect(run("pick_internet_max", { internet_max: "" }, "SANDBOX_INTERNET_MAX=allow-list\n"))
      .toMatchObject({ status: 0, stdout: "allow-list\n" });
    expect(run("pick_internet_max", { internet_max: "none" }, "SANDBOX_INTERNET_MAX=full\n"))
      .toMatchObject({ status: 0, stdout: "none\n" });
    const badMode = run("pick_internet_max", { internet_max: "open" });
    expect(badMode.status).toBe(1);
    expect(badMode.stderr).toContain("--internet-max is none, allow-list or full");

    expect(run("pick_egress_resolvers 0", { egress_resolvers: "" })).toMatchObject({ status: 0, stdout: "" });
    expect(run("pick_egress_resolvers 0", { egress_resolvers: "127.0.0.11:53" }).status).toBe(1);
    expect(run("pick_egress_resolvers 1", { egress_resolvers: "" }).status).toBe(1);
    expect(run("pick_egress_resolvers 1", { egress_resolvers: " 1.1.1.1:53, 9.9.9.9:53 " }))
      .toMatchObject({ status: 0, stdout: "1.1.1.1:53,9.9.9.9:53\n" });
    expect(run("pick_egress_resolvers 1", { egress_resolvers: "1.1.1.1:53,8.8.8.8:53,9.9.9.9:53" }))
      .toMatchObject({ status: 0, stdout: "1.1.1.1:53,8.8.8.8:53,9.9.9.9:53\n" });
    expect(run("pick_egress_resolvers 1", { egress_resolvers: "" }, "SANDBOX_RUNNER_EGRESS_RESOLVERS=9.9.9.9:53\n"))
      .toMatchObject({ status: 0, stdout: "9.9.9.9:53\n" });

    for (const bad of [
      "1.1.1.1:53,8.8.8.8:53,9.9.9.9:53,4.2.2.1:53",
      "1.1.1.1", "1.1.1.1:5353", "01.1.1.1:53", "[2606:4700:4700::1111]:53", "dns.example.org:53",
      "9.9.9.9:53,", ",9.9.9.9:53", "1.1.1.1:53,,9.9.9.9:53", "   ",
      "0.0.0.0:53", "10.0.0.1:53", "100.64.0.1:53", "127.0.0.11:53", "169.254.169.254:53",
      "172.16.0.1:53", "192.0.0.1:53", "192.0.2.1:53", "192.168.1.1:53",
      "198.18.0.1:53", "198.51.100.1:53", "203.0.113.1:53", "224.0.0.1:53",
    ]) {
      expect(run("pick_egress_resolvers 1", { egress_resolvers: bad }).status, `resolver ${bad}`).toBe(1);
    }

    expect(run("pick_egress_deny_cidrs 0", { egress_deny_cidrs: "" })).toMatchObject({ status: 0, stdout: "" });
    expect(run("pick_egress_deny_cidrs 0", { egress_deny_cidrs: "not-a-cidr" }).status).toBe(1);
    expect(run("pick_egress_deny_cidrs 1", { egress_deny_cidrs: "" }).status).toBe(1);
    expect(run("pick_egress_deny_cidrs 1", { egress_deny_cidrs: " none " })).toMatchObject({ status: 0, stdout: "none\n" });
    expect(run("pick_egress_deny_cidrs 1", { egress_deny_cidrs: " 198.51.100.10/32, 203.0.113.0/24 " }))
      .toMatchObject({ status: 0, stdout: "198.51.100.10/32,203.0.113.0/24\n" });
    expect(run("pick_egress_deny_cidrs 1", { egress_deny_cidrs: "" }, "SANDBOX_RUNNER_EGRESS_DENY_CIDRS=none\n"))
      .toMatchObject({ status: 0, stdout: "none\n" });

    for (const bad of [
      "198.51.100.10", "198.51.100.10/33", "198.51.100.10/08", "none,198.51.100.10/32",
      "2001:db8::/32", "198.51.100.10/32,", ",198.51.100.10/32", "198.51.100.10/32,,203.0.113.0/24", "   ",
    ]) {
      expect(run("pick_egress_deny_cidrs 1", { egress_deny_cidrs: bad }).status, `deny ${bad}`).toBe(1);
    }
  });

  it("verifies digest-pinned egress images when online and returns offline with an old egress image missing", () => {
    const src = readFileSync(SANDBOX_PREPARE, "utf8");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "offline-image-")));
    folders.push(dir);
    writeFileSync(join(dir, ".env"), `SANDBOX_EGRESS_IMAGE=${EGRESS_DIGEST}\n`);
    const egressReqLine = /^ {4}egress_required=.+$/m.exec(src)?.[0] ?? "";
    const egressIdLine = /^ {4}egress_id=.+$/m.exec(src)?.[0] ?? "";
    expect(egressReqLine).not.toBe("");
    expect(egressIdLine).not.toBe("");

    const offlineScript = [
      "set -euo pipefail", "env_file=.env", "docker() { exit 23; }",
      extractOneLineFn(src, "die"),
      extractOneLineFn(src, "env_get"),
      extractFn(src, "resolve_image"),
      egressReqLine,
      egressIdLine,
      'printf "%s" "$egress_id"',
    ].join("\n");
    const runOffline = (net_max: string, egress = "") =>
      spawnSync("bash", ["-c", offlineScript], { cwd: dir, env: { net_max, egress, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    expect(runOffline("none")).toMatchObject({ status: 0, stdout: "" });
    writeFileSync(join(dir, "egress-image.pin"), `${EGRESS_DIGEST}\n`);
    expect(runOffline("none")).toMatchObject({ status: 0, stdout: "" });
    expect(runOffline("none", EGRESS_DIGEST).status).not.toBe(0);
    expect(runOffline("full").status).not.toBe(0);

    const callsFile = join(dir, "docker-calls.log");
    const onlineScript = [
      "set -euo pipefail",
      "env_file=.env",
      `calls_file=${JSON.stringify(callsFile)}`,
      `docker() {
        printf '%s\\n' "$*" >> "$calls_file"
        if [ "$1" = pull ]; then [ "\${PULL_OK:-1}" = 1 ] || return 1; return 0; fi
        if [ "$1" = image ] && [ "$2" = inspect ]; then [ "\${INSPECT_OK:-1}" = 1 ] || return 1; printf '%s\\n' "\${INSPECT_ID}"; return 0; fi
        return 1
      }`,
      extractOneLineFn(src, "die"),
      extractOneLineFn(src, "env_get"),
      extractFn(src, "resolve_image"),
      'resolve_image egress "$egress" egress-image.pin SANDBOX_EGRESS_IMAGE 1',
    ].join("\n");
    const runOnline = (egress: string, extraEnv: Record<string, string> = {}) => {
      writeFileSync(callsFile, "");
      const result = spawnSync("bash", ["-c", onlineScript], {
        cwd: dir,
        env: { egress, INSPECT_ID: EGRESS_DIGEST, PATH: "/usr/bin:/bin", ...extraEnv },
        encoding: "utf8",
      });
      return { ...result, calls: readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean) };
    };

    const unpinned = runOnline("registry.invalid/agent-core-egress:latest");
    expect(unpinned.status).toBe(1);
    expect(unpinned.stderr).toContain("not pinned by digest");
    expect(unpinned.calls).toEqual([]);

    const pulled = runOnline(`registry.invalid/agent-core-egress@${EGRESS_DIGEST}`);
    expect(pulled).toMatchObject({ status: 0, stdout: `${EGRESS_DIGEST}\n` });
    expect(pulled.calls.some((line) => line.startsWith("pull "))).toBe(true);

    const pullFailed = runOnline(`registry.invalid/agent-core-egress@${EGRESS_DIGEST}`, { PULL_OK: "0" });
    expect(pullFailed.status).toBe(1);
    expect(pullFailed.stderr).toContain("could not pull egress image");

    const localOk = runOnline(EGRESS_DIGEST);
    expect(localOk).toMatchObject({ status: 0, stdout: `${EGRESS_DIGEST}\n` });
    expect(localOk.calls.some((line) => line.startsWith("pull "))).toBe(false);

    const localMismatch = runOnline(EGRESS_DIGEST, { INSPECT_ID: BOX_DIGEST });
    expect(localMismatch.status).toBe(1);
    expect(localMismatch.stderr).toContain("unexpected image id");
  });

  it("refuses silent isolation downgrade on upgrade and keeps browser online isolation at gvisor", () => {
    const src = readFileSync(SANDBOX_PREPARE, "utf8");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "isolation-upgrade-")));
    folders.push(dir);
    const envPath = join(dir, ".env");

    const script = [
      "set -euo pipefail",
      `env_file=${JSON.stringify(envPath)}`,
      'docker() { printf "%s\\n" "$DOCKER_RUNTIMES"; }',
      extractOneLineFn(src, "die"),
      extractOneLineFn(src, "say"),
      extractOneLineFn(src, "env_get"),
      extractFn(src, "pick_isolation"),
      extractFn(src, "pick_browser_online_isolation"),
      // Use the installer's assignments so printf cannot hide either refusal.
      'level="$(pick_isolation)"',
      'browser="$(pick_browser_online_isolation)"',
      'printf "%s %s\\n" "$level" "$browser"',
    ].join("\n");

    const run = (vars: Record<string, string>, envText = "") => {
      writeFileSync(envPath, envText);
      return spawnSync("bash", ["-c", script], {
        env: { isolation: "auto", browser_online_isolation: "", DOCKER_RUNTIMES: '{"runc":{}}', PATH: "/usr/bin:/bin", ...vars },
        encoding: "utf8",
      });
    };

    expect(run({})).toMatchObject({ status: 0, stdout: "container gvisor\n" });
    expect(run({ DOCKER_RUNTIMES: '{"runc":{},"runsc":{}}' })).toMatchObject({ status: 0, stdout: "gvisor gvisor\n" });

    const blockedDowngrade = run({}, "SANDBOX_RUNNER_ISOLATION=gvisor\n");
    expect(blockedDowngrade.status).toBe(1);
    expect(blockedDowngrade.stderr).toContain("SANDBOX_RUNNER_ISOLATION is gvisor");

    const blockedMicrovm = run({ DOCKER_RUNTIMES: '{"runc":{},"runsc":{}}' }, "SANDBOX_RUNNER_ISOLATION=microvm\n");
    expect(blockedMicrovm.status).toBe(1);
    expect(blockedMicrovm.stderr).toContain("refusing to downgrade automatically");

    expect(run({ isolation: "container" }, "SANDBOX_RUNNER_ISOLATION=gvisor\n"))
      .toMatchObject({ status: 0, stdout: "container gvisor\n" });
    expect(run({ browser_online_isolation: "container" }))
      .toMatchObject({ status: 0, stdout: "container container\n" });
    expect(run({ browser_online_isolation: "bogus" }).status).toBe(1);
  });

  it("detects old offline releases in doctor and restores SANDBOX_INTERNET_MAX=none when prepare fails against one", () => {
    const src = readFileSync(SANDBOX_PREPARE, "utf8");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "doctor-offline-release-")));
    folders.push(dir);
    const envPath = join(dir, ".env");

    const script = [
      "set -euo pipefail",
      `env_file=${JSON.stringify(envPath)}`,
      'compose() { printf "%s\\n" "$DOCTOR_OUT"; return "${DOCTOR_RC:-0}"; }',
      extractOneLineFn(src, "die"),
      extractOneLineFn(src, "say"),
      extractOneLineFn(src, "env_get"),
      extractFn(src, "env_set"),
      extractFn(src, "doctor_output_ok"),
      extractFn(src, "doctor"),
      extractFn(src, "prepare_doctor"),
      'prepare_doctor "$prev_net_max"',
    ].join("\n");

    const run = (netMax: string, prevNetMax: string, doctorOut: string, doctorRc = "0") => {
      writeFileSync(envPath, `SANDBOX_INTERNET_MAX=${netMax}\n`);
      const res = spawnSync("bash", ["-c", script], {
        env: { net_max: netMax, prev_net_max: prevNetMax, DOCTOR_OUT: doctorOut, DOCTOR_RC: doctorRc, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      return { ...res, envAfter: readFileSync(envPath, "utf8") };
    };

    expect(run("none", "", '{"event":"sandbox-runner-doctor","ready":true}').status).toBe(0);
    expect(run("allow-list", "none", '{"event":"sandbox-runner-doctor","ready":true,"internetCeiling":"allow-list","egress":true}').status).toBe(0);

    const legacyRelease = run("allow-list", "none", '{"event":"sandbox-runner-doctor","ready":true}');
    expect(legacyRelease.status).toBe(1);
    expect(legacyRelease.stderr).toContain("ENGINE_IMAGE does not support SANDBOX_INTERNET_MAX=allow-list");
    expect(legacyRelease.envAfter).toContain("SANDBOX_INTERNET_MAX=none\n");

    const fencedRelease = run(
      "full",
      "",
      '{"event":"sandbox-runner-error","reason":"setting-invalid","settings":["SANDBOX_RUNNER_INTERNET_CEILING"]}',
      "1",
    );
    expect(fencedRelease.status).toBe(1);
    expect(fencedRelease.stderr).toContain("ENGINE_IMAGE does not support SANDBOX_INTERNET_MAX=full");
    expect(fencedRelease.envAfter).toContain("SANDBOX_INTERNET_MAX=none\n");

    const probeFailure = run(
      "allow-list",
      "none",
      '{"event":"sandbox-runner-doctor","ready":false,"internetCeiling":"allow-list","egress":false}',
      "1",
    );
    expect(probeFailure.status).toBe(1);
    expect(probeFailure.stderr).toContain("the runner is not ready");
    expect(probeFailure.envAfter).toContain("SANDBOX_INTERNET_MAX=allow-list\n");
  });

  it("gates preflight before any host mutation, fails without partial installs, and leaves upstream network intact on --remove", () => {
    const src = readFileSync(SANDBOX_PREPARE, "utf8");
    const prepareBlock = /^ {2}prepare\)[\s\S]*?^esac$/m.exec(src)?.[0] ?? "";
    const removeBlock = /^remove\(\) \{[\s\S]*?^\}$/m.exec(src)?.[0] ?? "";

    expect(removeBlock).not.toBe("");
    expect(removeBlock).not.toMatch(/docker\s+network\s+(?:rm|remove)/);

    const dir = realpathSync(mkdtempSync(join(tmpdir(), "prepare-preflight-")));
    folders.push(dir);
    const envPath = join(dir, ".env");
    const logPath = join(dir, "mutators.log");
    const prepareBody = /^ {2}prepare\)\n([\s\S]*?) ;;\nesac$/m.exec(prepareBlock)?.[1] ?? "";
    expect(prepareBody).not.toBe("");

    const harnessScript = [
      "set -euo pipefail",
      `env_file=${JSON.stringify(envPath)}`,
      `log_file=${JSON.stringify(logPath)}`,
      'mount=/var/lib/agent-core/sandbox-workspace existing="" isolation=auto run_doctor=0',
      'pin=agent-core-pin-box-image egress_pin=agent-core-pin-egress-image',
      'socket_gid() { echo 999; }',
      'secrets_folder_ok() { :; }',
      'check_upstream_network() { [ "${UPSTREAM_CONFLICT:-0}" = 0 ] || die "upstream conflict"; }',
      'prepare_existing() { echo prepare_existing >> "$log_file"; }',
      'prepare_loop() { echo prepare_loop >> "$log_file"; }',
      'write_secret() { echo "write_secret $1" >> "$log_file"; }',
      'pin_image() { echo "pin_image $1 $2 $3" >> "$log_file"; }',
      'ensure_upstream_network() { echo ensure_upstream_network >> "$log_file"; }',
      `docker() {
        if [ "$1" = info ]; then echo '{"runc":{},"runsc":{}}'; return 0; fi
        if [ "$1" = pull ]; then return 0; fi
        if [ "$1" = image ] && [ "$2" = inspect ]; then printf '%s\\n' "\${6#*@}"; return 0; fi
        return 1
      }`,
      extractOneLineFn(src, "die"),
      extractOneLineFn(src, "say"),
      extractOneLineFn(src, "env_get"),
      extractFn(src, "env_set"),
      extractFn(src, "resolve_image"),
      extractFn(src, "pick_isolation"),
      extractFn(src, "pick_internet_max"),
      extractFn(src, "trim_ws"),
      extractFn(src, "is_public_ipv4"),
      extractFn(src, "pick_egress_resolvers"),
      extractFn(src, "pick_egress_deny_cidrs"),
      extractFn(src, "pick_browser_online_isolation"),
      prepareBody,
    ].join("\n");

    const baseEnv = `ENGINE_ROOT=/srv/agent-core\nSANDBOX_BOX_IMAGE=${BOX_DIGEST}\nSANDBOX_RUNNER_ISOLATION=gvisor\n`;
    const runPrepare = (vars: Record<string, string>) => {
      writeFileSync(envPath, baseEnv);
      writeFileSync(logPath, "");
      const res = spawnSync("bash", ["-c", harnessScript], {
        cwd: dir,
        env: {
          box: "", egress: "", internet_max: "", egress_resolvers: "", egress_deny_cidrs: "",
          browser_online_isolation: "", PATH: "/usr/bin:/bin", ...vars,
        },
        encoding: "utf8",
      });
      return {
        ...res,
        mutators: readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean),
        envAfter: readFileSync(envPath, "utf8"),
      };
    };

    const failCases: readonly [string, Record<string, string>][] = [
      ["missing resolvers", { internet_max: "allow-list", egress: EGRESS_DIGEST, egress_deny_cidrs: "none" }],
      ["private resolver", { internet_max: "allow-list", egress: EGRESS_DIGEST, egress_resolvers: "127.0.0.11:53", egress_deny_cidrs: "none" }],
      ["missing deny cidrs", { internet_max: "full", egress: EGRESS_DIGEST, egress_resolvers: "9.9.9.9:53" }],
      ["invalid deny cidr", { internet_max: "allow-list", egress: EGRESS_DIGEST, egress_resolvers: "9.9.9.9:53", egress_deny_cidrs: "198.51.100.10" }],
      ["unpinned egress image", { internet_max: "allow-list", egress: "agent-core-egress:latest", egress_resolvers: "9.9.9.9:53", egress_deny_cidrs: "none" }],
      ["upstream bridge conflict", { internet_max: "allow-list", egress: EGRESS_DIGEST, egress_resolvers: "9.9.9.9:53", egress_deny_cidrs: "none", UPSTREAM_CONFLICT: "1" }],
    ];
    for (const [label, vars] of failCases) {
      const failed = runPrepare(vars);
      expect(failed.status, label).toBe(1);
      expect(failed.mutators, `${label} mutated host`).toEqual([]);
      expect(failed.envAfter, `${label} modified .env`).toBe(baseEnv);
    }

    const offlineUpgrade = runPrepare({});
    expect(offlineUpgrade.status, offlineUpgrade.stderr).toBe(0);
    expect(offlineUpgrade.envAfter).toContain("SANDBOX_INTERNET_MAX=none\n");
    expect(offlineUpgrade.envAfter).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=gvisor\n");
    expect(offlineUpgrade.envAfter).not.toContain("SANDBOX_EGRESS_IMAGE=");
    expect(offlineUpgrade.mutators).not.toContain("ensure_upstream_network");

    const onlinePrepared = runPrepare({
      internet_max: "allow-list",
      egress: EGRESS_DIGEST,
      egress_resolvers: " 1.1.1.1:53, 9.9.9.9:53 ",
      egress_deny_cidrs: " 198.51.100.10/32 ",
    });
    expect(onlinePrepared.status, onlinePrepared.stderr).toBe(0);
    expect(onlinePrepared.envAfter).toContain("SANDBOX_INTERNET_MAX=allow-list\n");
    expect(onlinePrepared.envAfter).toContain(`SANDBOX_EGRESS_IMAGE=${EGRESS_DIGEST}\n`);
    expect(onlinePrepared.envAfter).toContain("SANDBOX_RUNNER_EGRESS_RESOLVERS=1.1.1.1:53,9.9.9.9:53\n");
    expect(onlinePrepared.envAfter).toContain("SANDBOX_RUNNER_EGRESS_DENY_CIDRS=198.51.100.10/32\n");
    expect(onlinePrepared.envAfter).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=gvisor\n");
    expect(onlinePrepared.mutators).toContain(`pin_image agent-core-pin-egress-image egress-image ${EGRESS_DIGEST}`);
    expect(onlinePrepared.mutators).toContain("ensure_upstream_network");
  });
});
