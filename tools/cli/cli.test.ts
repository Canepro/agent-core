import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { catalogue, groups } from "./catalogue.ts";
import { imageDriver } from "./drivers/image.ts";
import { shown } from "./output.ts";
import { addTarget, cleanup, cli, type Fixture, fixture, health, read } from "./test/harness.ts";

// The interface rules of ADR 0033 at the CLI's boundary: help from the
// catalogue, target choice, plan and confirmation, --json, exit codes and
// the in-image mode. Each run is the real CLI as its own process.

let f: Fixture;
beforeAll(() => { f = fixture(); });
afterAll(() => { cleanup(f); });

const list = () => join(f.home, ".config", "agent-core", "targets.json");

describe("help and usage", () => {
  it("lists the groups, one line each, and prints one catalogue example per command in group help", async () => {
    const top = await cli(f, []);
    expect(top.code).toBe(0);
    expect(top.stdout.split("\n").filter((line) => /^ {2}\w/.test(line)).map((line) => line.trim().split(/\s+/)[0])).toEqual(["status", "usage", "skills", "app", "receipt", "ledger", "agents", "connector", "models", "self"]);
    for (const group of Object.keys(groups)) {
      const result = await cli(f, [group, "--help"]);
      expect(result.code).toBe(0);
      if (group === "app") expect(result.stdout).toContain("agent-core app install [--zip <zip>] [--sha256 <sha256>] [--target <name>] [--apply [--yes]] [--json]");
      if (group === "status") {
        expect(result.stdout).toMatch(/BLOCKED +Service down/);
        expect(result.stdout).toContain("Exit codes: 0, 1, 2, 3, 64.");
      }
      const entries = catalogue.filter((entry) => entry.path.split(" ")[0] === group);
      const lines = result.stdout.split("\n");
      expect(lines.filter((line) => line.trimStart().startsWith("Example:")), group).toHaveLength(entries.length);
      for (const { path, example, flags, target, args } of entries) {
        expect(example).toMatch(new RegExp(`^agent-core ${path}( |$)`));
        expect(example).not.toMatch(/[<>]|--apply|--yes/);
        const index = lines.findIndex((line) => line.trim() === `Example: ${example}`);
        const usage = lines[index - 1] ?? "";
        expect(usage).toMatch(new RegExp(`^  agent-core ${path} `));
        const options: Record<string, { type: "string" | "boolean" }> = {};
        for (const flag of target ? [...flags, "target"] : flags) options[flag] = { type: usage.includes(`[--${flag} <`) ? "string" : "boolean" };
        const { positionals } = parseArgs({ args: example.split(" ").slice(1 + path.split(" ").length), options, strict: true, allowPositionals: true });
        const spec = args.split(" ").filter(Boolean);
        expect(positionals.length, path).toBeGreaterThanOrEqual(spec.filter((arg) => arg.startsWith("<")).length);
        expect(positionals.length, path).toBeLessThanOrEqual(spec.length);
      }
    }
  });

  it("hides the user and query values when suggesting a command with a URL flag", () => {
    expect(shown("--workspace=https://demo@chat.example.invalid/?room=lobby&page=2"))
      .toBe("'--workspace=https://REDACTED@chat.example.invalid/?room=REDACTED&page=REDACTED'");
  });

  it("shows just the requested command's states and exit codes in command help", async () => {
    const result = await cli(f, ["status", "doctor", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/BLOCKED +The runner answered that it is not ready/);
    expect(result.stdout).toContain("Exit codes: 0, 1, 2, 3, 64.");
    expect(result.stdout).not.toContain("Service down");
  });

  it.each([
    [["app", "launch"], "unknown command"],
    [["app", "show", "--force"], "has no --force"],
    [["app", "package", "--target", "test"], "acts on no deployment and takes no --target"],
    [["receipt"], "usage: agent-core receipt <reply-id>"],
    [["app", "show"], "no targets yet"],
  ])("refuses %j as a usage error, exit 64", async (args, message) => {
    const result = await cli(f, args);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain(message);
    expect(result.stdout).toBe("");
  });
});

describe("the target list", () => {
  it("plans an add without writing it, refuses --apply without a terminal, and writes it with --yes", async () => {
    const args = ["self", "targets", "add", "test", "--team", "ledger", "--driver", "workspace", "--workspace", "http://127.0.0.1:9"];
    const planned = await cli(f, args);
    expect(planned.code).toBe(0);
    expect(planned.stdout).toMatch(/^OK +Plan only, nothing changed: add target test on this machine/);
    expect(planned.stdout).toContain("add target test: team ledger, driver workspace, settings workspace");
    expect(planned.stdout).toContain("make test the default");
    expect(planned.stdout).toContain(`Next      agent-core ${args.join(" ")} --apply`);
    expect(read(list())).toBe("");
    const scripted = await cli(f, [...args, "--apply"]);
    expect(scripted.code).toBe(64);
    expect(scripted.stderr).toContain("pass --yes");
    expect(read(list())).toBe("");
    await addTarget(f);
    expect(JSON.parse(read(list()))).toMatchObject({ default: "test", targets: [{ name: "test", team: "ledger", driver: "workspace" }] });
  });

  it("refuses an entry that would not be valid, naming the field and never the value", async () => {
    const result = await cli(f, ["self", "targets", "add", "bad", "--team", "ledger", "--driver", "workspace", "--workspace", "ftp://evil.invalid", "--apply", "--yes"]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("Target bad would not be valid: workspace missing or wrong; nothing written");
    expect(result.stdout).not.toContain("evil");
    expect(read(list())).not.toContain("bad");
  });

  it("asks before applying on a terminal: n declines with exit 1 and y applies", async () => {
    const before = read(list());
    const declined = await cli(f, ["self", "targets", "add", "second", "--team", "ledger", "--driver", "workspace", "--workspace", "http://127.0.0.1:9", "--apply"], { tty: true, input: "n\r" });
    expect(declined.stdout).toContain("Apply to this machine? [y/N]");
    expect(declined.stdout).toContain("ATTENTION Not applied, nothing changed");
    expect(declined.code).toBe(1);
    expect(read(list())).toBe(before);
    const applied = await cli(f, ["self", "targets", "add", "second", "--team", "ledger", "--driver", "workspace", "--workspace", "http://127.0.0.1:9", "--apply"], { tty: true, input: "YES\r" });
    expect(applied.code).toBe(0);
    expect((JSON.parse(read(list())) as { targets: unknown[] }).targets).toHaveLength(2);
    expect(declined.stdout).toMatch(/Next +agent-core self --help/);
  });

  it("keeps the schema-1 JSON keys and values for OK and non-OK answers", async () => {
    const listed = await cli(f, ["self", "targets", "list", "--json"]);
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual({
      schema: 1, state: "OK", answer: "2 targets, default test", plan: null, next: null,
      evidence: ["test · team ledger · driver workspace · default · valid", "second · team ledger · driver workspace · valid"],
    });
    const blocked = await cli(f, ["status", "--json"]);
    expect(blocked.code).toBe(2);
    expect(JSON.parse(blocked.stdout)).toEqual({
      schema: 1, state: "BLOCKED", answer: "status is not available on the workspace driver",
      evidence: [], plan: null, next: "agent-core status --help",
    });
  });

  it("refuses an unknown or invalid --target", async () => {
    const unknown = await cli(f, ["app", "show", "--target", "nowhere"]);
    expect(unknown.code).toBe(64);
    expect(unknown.stderr).toContain("unknown target nowhere; known targets: test, second");
    const saved = read(list());
    const broken = JSON.parse(saved) as { targets: { name: string; team: string }[] };
    broken.targets[1]!.team = "no-such-team";
    Object.assign(broken.targets[1]!, { driver: "constructor", settings: null });
    writeFileSync(list(), JSON.stringify(broken));
    const invalid = await cli(f, ["app", "show", "--target", "second"]);
    expect(invalid.code).toBe(64);
    expect(invalid.stderr).toContain("target second is not valid: team, driver missing or wrong");
    expect(invalid.stderr).not.toContain("no-such-team");
    broken.targets[1]!.name = "second target\r";
    writeFileSync(list(), JSON.stringify(broken));
    const use = await cli(f, ["self", "targets", "use", broken.targets[1]!.name]);
    writeFileSync(list(), saved);
    expect(use.code).toBe(2);
    expect(use.stdout).toContain("Next      agent-core self targets add 'second target\\x0d' …");
  });

  it("makes another target the default, and refuses an unknown name", async () => {
    expect((await cli(f, ["self", "targets", "use", "missing", "--apply", "--yes"])).code).toBe(64);
    const used = await cli(f, ["self", "targets", "use", "second", "--apply", "--yes"]);
    expect(used.code).toBe(0);
    expect(JSON.parse(readFileSync(list(), "utf8"))).toMatchObject({ default: "second" });
    expect((await cli(f, ["self", "targets", "use", "test", "--apply", "--yes"])).code).toBe(0);
  });
});

describe("target answers", () => {
  const image = { AGENT_CORE_CLI_IMAGE: "1", AGENT_CORE_TEAM: "ledger" };

  it.each([
    [["status", "doctor"], image, 1, "ATTENTION", "agent-core status --help"],
    [["receipt", "reply-42"], image, 2, "BLOCKED", "agent-core status"],
    [["app", "package"], image, 2, "BLOCKED", "agent-core app --help"],
    [["app", "show"], { AGENT_CORE_RC_TOKEN: "" }, 3, "ERROR", "agent-core self targets list"],
  ] as const)("gives one next command for %j when the result is not OK", async (args, env, code, state, next) => {
    const result = await cli(f, [...args], { env });
    expect(result.code).toBe(code);
    expect(result.stdout.startsWith(state)).toBe(true);
    expect(result.stdout.split("\n").filter((line) => line.startsWith("Next"))).toEqual([`Next      ${next}`]);
  });

  it.each([[["status", "--target", "test"]], [["self", "targets", "list"]], [["self", "update"]]])("refuses %j as a usage error", async (args) => {
    const result = await cli(f, args, { env: image });
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("inside the image agent-core acts only on its own service");
  });

  it("blocks an install inside the image before any plan", async () => {
    const install = await cli(f, ["app", "install", "--json"], { env: image });
    expect(install.code).toBe(2);
    expect(JSON.parse(install.stdout)).toMatchObject({ state: "BLOCKED", plan: null });
  });

  it("reads the service beside it for status, with no target list", async () => {
    const skillsCommit = (JSON.parse(readFileSync(join(f.checkout, "teams", "ledger", "skills.json"), "utf8")) as { commit: string }).commit;
    const server = createServer((request, response) => {
      response.writeHead(request.url === "/healthz" ? 200 : 404, { "content-type": "application/json" });
      response.end(health({ skillsCommit, status: "degraded", connections: { model: { status: "ok" }, github: { status: "degraded", detail: "Customer Ltd ticket 4711 body" }, jira: { status: "off", detail: "no tool of this team uses it" } } }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const result = await cli(f, ["status"], { env: { ...image, AGENT_CORE_SERVICE_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` } });
      expect(result.code).toBe(1);
      expect(result.stdout).toMatch(/^ATTENTION +Ledger agent's service is up on this service/);
      expect(result.stdout).toContain("1 of 2 connections ok");
      expect(result.stdout).toContain("github degraded");
      // A connection no tool of the team uses is neither counted nor listed.
      expect(result.stdout).not.toContain("jira");
      expect(result.stdout).not.toContain("Customer Ltd");
    } finally {
      server.close();
    }
  });

  /** Runs `status` against a fake /healthz answering `status` with `body`. */
  const statusAgainst = async (code: number, body: string, extra: string[] = []) => {
    const server = createServer((request, response) => {
      response.writeHead(request.url === "/healthz" ? code : 404, { "content-type": "application/json" });
      response.end(body);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try { return await cli(f, ["status", ...extra], { env: { ...image, AGENT_CORE_SERVICE_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` } }); }
    finally { server.close(); }
  };

  it("says the legacy service is up, never that the bot answers, when every connection is ok", async () => {
    const skillsCommit = (JSON.parse(readFileSync(join(f.checkout, "teams", "ledger", "skills.json"), "utf8")) as { commit: string }).commit;
    const result = await statusAgainst(200, health({ skillsCommit, status: "ok", connections: { model: { status: "ok" } } }));
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toMatch(/^OK +Ledger agent's service is up on this service/);
    expect(result.stdout).not.toContain("answering");
  });

  it.each([
    ["every agent listening", 200, [{ agentId: "qa", listening: true, tokenState: "present" }, { agentId: "support", listening: true, tokenState: "present" }], 0, /^OK +2 token agent\(s\) listening on this service/],
    ["one agent down", 200, [{ agentId: "qa", listening: true, tokenState: "present" }, { agentId: "support", listening: false, tokenState: "present" }], 1, /^ATTENTION +1 of 2 token agent\(s\) listening/],
    ["a token that needs replacing", 200, [{ agentId: "qa", listening: true, tokenState: "needs-token" }], 1, /^ATTENTION +1 of 1 token agent\(s\) listening/],
    ["no agent listening", 503, [{ agentId: "qa", listening: false, tokenState: "needs-token" }], 2, /^BLOCKED +No token agent is listening on this service/],
  ])("reads the token engine's /healthz with %s", async (_case, code, agents, exit, answer) => {
    const result = await statusAgainst(code, JSON.stringify({ listening: agents.some((agent) => agent.listening), agents }));
    expect(result.code, result.stdout + result.stderr).toBe(exit);
    expect(result.stdout).toMatch(answer);
    for (const agent of agents) expect(result.stdout).toContain(`${agent.agentId} ${agent.listening ? "listening" : "down"} (${agent.tokenState})`);
  });

  // An operator who sees every agent listening would not know a file entry or a retirement is waiting on them.
  it("names the agents the owner resolver holds and the retirements that wait, from the token engine's /healthz", async () => {
    const agents = [{ agentId: "qa", listening: true, tokenState: "present" }];
    const admin = { held: [], agents: { held: [{ agentId: "filed", reason: "id-held-by-admin-agent" }], retiring: [{ agentId: "old", reason: "token-shared" }] } };
    const result = await statusAgainst(200, JSON.stringify({ listening: true, agents, status: "degraded", admin }));
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toMatch(/^ATTENTION +1 of 1 token agent\(s\) listening/);
    expect(result.stdout).toContain("filed held (id-held-by-admin-agent)");
    expect(result.stdout).toContain("old retiring (token-shared)");
  });

  it("reports an admin-enabled empty engine waiting for its first agent as ATTENTION with a create next step, while keeping outages and holds BLOCKED", async () => {
    const empty = { listening: false, status: "ok", noAgentYet: true, ok: true, agents: [] };
    const waiting = await statusAgainst(200, JSON.stringify(empty), ["--json"]);
    expect(waiting.code, waiting.stdout + waiting.stderr).toBe(1);
    expect(JSON.parse(waiting.stdout)).toEqual({
      schema: 1,
      state: "ATTENTION",
      answer: "No agent yet on this service",
      evidence: ["agents: 0 of 0 listening", "waiting for first agent"],
      plan: null,
      next: "In Rocket.Chat, run /agent-admin agents create. For terminal setup, run agent-core agents create --help on the operator machine.",
    });
    for (const [code, body] of [
      [503, empty],
      [200, { ...empty, ok: false }],
      [200, { ...empty, noAgentYet: false }],
      [200, { ...empty, admin: { agents: { held: [{ agentId: "old", reason: "owner-conflict" }] } } }],
      [200, { ...empty, admin: { agents: { retiring: [{ agentId: "old", reason: "token-shared" }] } } }],
    ] as const) {
      const result = await statusAgainst(code, JSON.stringify(body));
      expect(result.code, result.stdout + result.stderr).toBe(2);
      expect(result.stdout).toMatch(/^BLOCKED +No token agent is listening on this service/);
      expect(result.stdout).not.toContain("agents create");
    }
  });

  it("session-admin: status shows capability reasons and ignores unknown or private fields", async () => {
    const agents = [{ available: false, reason: "sessions-unsupported" }, { available: true }, { available: false, reason: "consent-cleanup" },
      { available: false, reason: "unrecognised-value" }, { available: true, cards: ["click", "type", "select"], open: 1 }]
      .map((sessions, i) => ({ agentId: "bot" + String(i), listening: true, tokenState: "present",
        browser: { preview: { available: true }, sessions, ...(sessions.open && { setting: "ask" }) } }));
    const result = await statusAgainst(200, JSON.stringify({ listening: true, agents }));
    expect(result.stdout).toContain("browser preview available, sessions sessions-unsupported");
    expect(result.stdout).toContain("sessions available");
    expect(result.stdout).toContain("sessions consent-cleanup");
    expect(result.stdout).not.toMatch(/unrecognised-value|browser ask|open 1|click\/type\/select/);
  });

  it("asks the token engine's own port, 8090, when the registry is set and no URL is", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ listening: true, agents: [{ agentId: "qa", listening: true, tokenState: "present" }] }))));
    try {
      const shown = await imageDriver({ TOKEN_AGENT_REGISTRY: "/agents/registry.json" }).show();
      expect(fetched.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8090/healthz");
      expect(shown.health?.agents).toEqual([{ agentId: "qa", listening: true, tokenState: "present" }]);
      await imageDriver({}).show();
      expect(fetched.mock.calls[1]?.[0]).toBe("http://127.0.0.1:8080/healthz");
    } finally {
      fetched.mockRestore();
    }
  });

  it.each([
    ["a single agent record alone", { TOKEN_AGENT_RECORD: "{}" }],
    ["a registry beside a leftover legacy port", { TOKEN_AGENT_REGISTRY: "/agents/registry.json", AGENT_CORE_PORT: "8080" }],
  ])("asks 8090 in token mode with %s", async (_case, env) => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ listening: true, agents: [{ agentId: "qa", listening: true, tokenState: "present" }] }))));
    try {
      await imageDriver(env).show();
      expect(fetched.mock.calls[0]?.[0]).toBe("http://127.0.0.1:8090/healthz");
    } finally {
      fetched.mockRestore();
    }
  });

  it("reports a service waiting for ownership as BLOCKED, not healthy (ADR 0050)", async () => {
    const server = createServer((request, response) => {
      response.writeHead(request.url === "/healthz" ? 200 : 503, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, ownership: "waiting", waitingFor: "another copy of the ledger deployment holds this database and schema; this copy takes over when it is gone", holderTeam: "ledger" }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const env = { ...image, AGENT_CORE_SERVICE_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
      const result = await cli(f, ["status"], { env });
      expect(result.code, result.stdout + result.stderr).toBe(2);
      expect(result.stdout).toMatch(/^BLOCKED +The service on this service is running but not ready: it is waiting for ownership of its database and schema, held by another copy of the ledger deployment/);
    } finally {
      server.close();
    }
  });
});
