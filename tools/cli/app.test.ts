import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { packageTokenApp } from "../token-app/package.ts";
import { addTarget, cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

// app show, package and install of the token relay app, against a local fake
// of the Rocket.Chat REST API. Rocket.Chat replies that echo a canary stand
// in for bodies that carry user data or a secret.

const canary = "cobalt-harbor-canary-value";
const secret = "synthetic-relay-secret-wren";
/** The relay this checkout packages, read from tools/token-app/app.json by the packager. */
const relay = packageTokenApp();
const appId = relay.manifest.id, packaged = relay.manifest.version, name = String(relay.manifest["name"]);

/** A setting as a saved string, or as Rocket.Chat's raw entry, where a never-saved setting has value null and its packageValue default. */
type Setting = string | { value: unknown; packageValue: unknown };
interface Workspace { version?: string; status?: string; settings: Record<string, Setting>; refuseApps?: boolean; uploadFails?: boolean; dropUpload?: boolean; dropDisable?: boolean }
let ws: Workspace;
let calls: { route: string; token: string | undefined }[];
let f: Fixture;
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const route = `${request.method ?? ""} ${request.url ?? ""}`;
      const body = Buffer.concat(chunks).toString("utf8");
      calls.push({ route, token: request.headers["x-auth-token"] as string | undefined });
      const answer = (value: unknown, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };
      if (ws.refuseApps === true && (request.url ?? "").startsWith("/api/apps")) { answer({ success: false, error: `user ${canary} lacks manage-apps`, errorType: "error-unauthorized" }, 403); return; }
      if (route === "GET /api/apps/installed") { answer({ apps: ws.version === undefined ? [] : [{ id: appId, version: ws.version, status: ws.status ?? "manually_enabled" }] }); return; }
      if (route === `GET /api/apps/${appId}/settings`) { answer({ settings: Object.fromEntries(Object.entries(ws.settings).map(([id, setting]) => [id, typeof setting === "string" ? { id, value: setting } : { id, ...setting }])) }); return; }
      if (route === `GET /api/apps/${appId}/status`) { answer({ status: ws.status ?? "manually_enabled" }); return; }
      if (route === "POST /api/apps" || route === `POST /api/apps/${appId}`) {
        if (ws.dropUpload === true) { request.socket.destroy(); return; }
        if (ws.uploadFails === true) { answer({ success: false, error: `bad package from ${canary}`, errorType: "error-app-invalid" }, 400); return; }
        ws.version = packaged; answer({ success: true }); return;
      }
      if (route === `POST /api/apps/${appId}/status`) {
        ws.status = (JSON.parse(body) as { status: string }).status;
        // The workspace applies the disable and then the connection breaks.
        if (ws.dropDisable === true && ws.status === "manually_disabled") { request.socket.destroy(); return; }
        answer({ success: true }); return;
      }
      answer({ success: false }, 404);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  f = fixture();
  await addTarget(f, { workspace: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` });
});
afterAll(() => { server.close(); cleanup(f); });
beforeEach(() => {
  calls = [];
  ws = { version: packaged, settings: { engine_url: "http://token-agents:8090", relay_secret: secret, routes_json: "{}" } };
});

const writes = () => calls.filter((call) => call.route.startsWith("POST "));

describe("app show", () => {
  it("answers OK for the packaged version, enabled and configured, with setting names only", async () => {
    const result = await cli(f, ["app", "show"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^OK +${name} ${packaged.replaceAll(".", "\\.")} is enabled and configured on test`));
    expect(result.stdout).toContain("unset settings: none");
    expect(result.stdout).not.toContain(secret);
    expect(calls.every((call) => call.token === "synthetic-token-heron")).toBe(true);
  });

  it.each([
    ["not installed", { version: undefined }, 2, "is not installed on test"],
    ["disabled", { status: "manually_disabled" }, 2, "is installed but disabled"],
    ["without its secret", { settings: { engine_url: "http://token-agents:8090", relay_secret: "" } }, 2, "relay_secret is unset"],
    ["with its secret never saved", { settings: { engine_url: "http://token-agents:8090", relay_secret: { value: null, packageValue: "" } } }, 2, "relay_secret is unset"],
    ["older", { version: "0.0.9" }, 1, `0.0.9 is installed, and this CLI packages ${packaged}`],
  ])("answers for an app %s", async (_case, change, code, message) => {
    ws = { ...ws, ...change };
    const result = await cli(f, ["app", "show"]);
    expect(result.code).toBe(code);
    expect(result.stdout).toContain(message);
  });

  // routes_json is optional: the relay ships it as "{}" (tools/token-app/src/TokenRelayApp.ts) and
  // treats empty or absent as no overrides. 0.1.1 also had agent_bot_users_json, which an in-place
  // upgrade can leave behind and 0.1.2 ignores.
  it.each([
    ["on a fresh install, never saved", { routes_json: { value: null, packageValue: "{}" } }],
    ["at the shipped default", { routes_json: "{}" }],
    ["set empty", { routes_json: "" }],
    ["absent", {}],
    ["with valid overrides", { routes_json: "{\"qa\":\"qa\",\"help\":\"support\"}" }],
    ["after an upgrade from 0.1.1 left an empty bot map", { routes_json: "{}", agent_bot_users_json: "{}" }],
    ["after an upgrade from 0.1.1 left a malformed bot map", { routes_json: "{}", agent_bot_users_json: "{bad" }],
  ])("answers OK with routes_json %s", async (_case, routing: Record<string, Setting>) => {
    ws.settings = { engine_url: "http://token-agents:8090", relay_secret: secret, ...routing };
    const result = await cli(f, ["app", "show"]);
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain("unset settings: none");
    expect(result.stdout).not.toContain("invalid routing");
  });

  it.each([
    ["whitespace only", "   "],
    ["malformed", "{bad"],
    ["an array", "[]"],
    ["null", "null"],
    ["with a whitespace-only alias", "{\" \":\"qa\"}"],
    ["with an alias outside the relay's grammar", "{\"Q A\":\"qa\"}"],
    ["with an agent id outside the relay's grammar", "{\"qa\":\"-qa\"}"],
    ["with an agent id that is not a string", "{\"qa\":123}"],
  ])("answers ATTENTION for routes_json %s, naming the setting and never its value", async (_case, routes) => {
    ws.settings = { ...ws.settings, routes_json: routes };
    const result = await cli(f, ["app", "show"]);
    expect(result.code, result.stdout).toBe(1);
    expect(result.stdout).toMatch(/^ATTENTION .*routes_json is invalid on test/);
    expect(result.stdout).toContain("invalid routing: routes_json");
    for (const value of [routes.trim(), secret]) if (value !== "") expect(result.stdout).not.toContain(value);
  });

  it("answers ERROR for a token with no right to read apps, without the reply body", async () => {
    ws.refuseApps = true;
    const result = await cli(f, ["app", "show"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("Reading the installed apps failed: HTTP 403 (error-unauthorized)");
    expect(result.stdout).not.toContain(canary);
  });
});

describe("app package and install", () => {
  let zip: string;
  const install = (...flags: string[]) => cli(f, ["app", "install", "--zip", zip, "--sha256", relay.sha256, ...flags]);

  beforeAll(async () => {
    zip = join(f.root, "relay.zip");
    const packed = await cli(f, ["app", "package", zip]);
    expect(packed.code, packed.stdout).toBe(0);
  });

  it("writes the zip the packager builds, and passes --command and --shortcuts to it", async () => {
    expect(readFileSync(zip).equals(relay.zip)).toBe(true);
    const named = await cli(f, ["app", "package", "--command", "agent-token", "--shortcuts", "qa,support", join(f.root, "named.zip")]);
    expect(named.code, named.stdout).toBe(0);
    expect(readFileSync(join(f.root, "named.zip")).equals(packageTokenApp({ command: "agent-token", shortcuts: ["qa", "support"] }).zip)).toBe(true);
    expect((await cli(f, ["app", "package", "--command", "Bad Name", join(f.root, "bad.zip")])).code).toBe(2);
  });

  it("plans with no write, then upgrades and enables, keeping the settings", async () => {
    const planned = await install();
    expect(planned.code).toBe(0);
    expect(planned.stdout).toContain(`upgrade ${packaged} to ${relay.manifest.nameSlug} ${packaged}`);
    expect(writes()).toEqual([]);
    const result = await install("--apply", "--yes");
    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout).toContain(`Upgraded ${name} ${packaged} on test, enabled`);
    expect(writes().map((call) => call.route)).toEqual([`POST /api/apps/${appId}/status`, `POST /api/apps/${appId}`, `POST /api/apps/${appId}/status`]);
    expect(calls.some((call) => call.route.includes("/settings"))).toBe(false);
  });

  it("enables the old version again when the upgrade upload is refused or the workspace stops answering", async () => {
    for (const drop of [false, true]) {
      ws.uploadFails = true;
      ws.dropUpload = drop;
      const result = await install("--apply", "--yes");
      expect(result.code).toBe(3);
      expect(result.stdout).toContain(drop ? `App upgrade failed: HTTP 0; ${packaged} is enabled again` : `App upgrade failed: HTTP 400 (error-app-invalid); ${packaged} is enabled again`);
      expect(result.stdout).not.toContain(canary);
      expect(ws.status).toBe("manually_enabled");
    }
  });

  it("goes on and enables the app when the answer to the disable call is lost", async () => {
    ws.dropDisable = true;
    const result = await install("--apply", "--yes");
    expect(result.code, result.stdout).toBe(0);
    expect(ws.status).toBe("manually_enabled");
  });

  it("answers BLOCKED when the token cannot manage apps, and writes nothing", async () => {
    ws.refuseApps = true;
    const result = await install("--apply", "--yes");
    expect(result.code).toBe(2);
    expect(result.stdout).not.toContain(canary);
    expect(writes()).toEqual([]);
  });

  it("refuses a missing, wrong or tampered checksum before any workspace call", async () => {
    expect((await cli(f, ["app", "install", "--apply", "--yes"])).code).toBe(2);
    expect((await cli(f, ["app", "install", "--zip", zip, "--sha256", "0".repeat(64), "--apply", "--yes"])).stdout).toContain("sha256 mismatch");
    writeFileSync(join(f.root, "tampered.zip"), Buffer.concat([relay.zip, Buffer.from("x")]));
    expect((await cli(f, ["app", "install", "--zip", join(f.root, "tampered.zip"), "--sha256", relay.sha256, "--apply", "--yes"])).code).toBe(2);
    expect(calls).toEqual([]);
  });
});
