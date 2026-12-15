import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connectorCatalogue } from "../../service/admin-client/connector-catalogue.ts";
import { addTarget, cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

// Real CLI contract for `agent-core connector list [id]`: offline reference lookup (never dialing a default target),
// fixed vs variable operator setup commands, unknown-id refusal, remote `--target` status reads (on, off, unavailable,
// old engine 404, malformed 200, 401 without bearer leak), workspace target refusal, and in-image behavior.

interface Row {
  id: string; title: string; group: string; example: string; setup: string; command: string;
  docs: string; endpoint?: string; status: string; configured: number | null; available: number | null;
}
interface Payload { schema: number; state: string; answer: string; evidence: string[]; plan: unknown; next: string | null; rows?: Row[] }

let f: Fixture;
let server: Server;
let bearer: string;
let requests = 0;
let candidate: unknown;
let respond: () => { status: number; body: string } = () => ({ status: 200, body: JSON.stringify({ state: "off", items: [] }) });

const parse = (stdout: string): Payload => JSON.parse(stdout) as Payload;

beforeAll(async () => {
  f = fixture();
  bearer = randomBytes(32).toString("base64url");
  const tokenFile = join(f.root, "admin.token");
  writeFileSync(tokenFile, `${bearer}\n`, { mode: 0o600 });
  server = createServer((request, response) => {
    requests += 1;
    const preview = request.url === "/v1/admin/connectors/zone-preview" && request.method === "POST";
    if (!preview && (request.url !== "/v1/admin/connectors/catalogue" || request.method !== "GET")) {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not-found" }));
      return;
    }
    if (request.headers.authorization !== `Bearer ${bearer}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (preview) candidate = JSON.parse(Buffer.concat(chunks).toString()) as unknown;
      const next = respond();
      response.writeHead(next.status, { "content-type": "application/json" });
      response.end(next.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  // Make the remote target default so offline tests prove `connector list` never dials the default target without `--target`.
  const added = await cli(f, ["self", "targets", "add", "lab", "--team", "ledger", "--driver", "remote", "--admin", origin, "--token-file", tokenFile, "--apply", "--yes"]);
  if (added.code !== 0) throw new Error(`adding remote target failed: ${added.stdout}${added.stderr}`);
  await addTarget(f);
});

afterAll(() => {
  server.close();
  cleanup(f);
});

describe("agent-core connector list", () => {
  const fixed = connectorCatalogue.find((choice) => choice.endpoint !== undefined)!;
  const variable = connectorCatalogue.find((choice) => choice.endpoint === undefined)!;
  const omitted = connectorCatalogue.find((choice) => choice.id !== fixed.id && choice.id !== variable.id)!;

  it("lists setup options offline with status unknown and never calls the default target", async () => {
    const before = requests;
    const result = await cli(f, ["connector", "list", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    expect(requests).toBe(before);
    const body = parse(result.stdout);
    expect(body.schema).toBe(1);
    expect(body.state).toBe("OK");
    expect(body.answer).toContain("status unknown");
    expect(body.answer).toContain("--target <name>");
    expect(body.rows?.map((row) => row.id).slice(0, 4)).toEqual(["jira", "github", "zoho-desk", "zoho-crm"]);
    expect(body.rows?.every((row) => row.status === "unknown" && row.configured === null && row.available === null)).toBe(true);
  });

  it("shows clean operator setup steps for fixed and private destinations on drill-in", async () => {
    expect(fixed).toBeDefined();
    expect(variable).toBeDefined();
    const before = requests;
    const fixedRun = await cli(f, ["connector", "list", fixed.id, "--json"]);
    expect(fixedRun.code, fixedRun.stderr).toBe(0);
    const fixedBody = parse(fixedRun.stdout);
    expect(fixedBody.rows).toHaveLength(1);
    expect(fixedBody.evidence.join(" ")).toContain(`--preset ${fixed.id} --name <name> --personal --issuer`);
    expect(fixedBody.evidence.join(" ")).toContain("sign in privately");
    expect(fixedBody.rows?.[0]?.command).toContain(`node /app/service/connectors/command.ts add --preset ${fixed.id} --name <name>`);
    expect(fixedBody.rows?.[0]?.endpoint).toBe(fixed.endpoint);
    expect(fixedBody.evidence.some((line) => line === `endpoint: ${fixed.endpoint ?? ""}`)).toBe(true);

    const variableRun = await cli(f, ["connector", "list", variable.id, "--json"]);
    expect(variableRun.code, variableRun.stderr).toBe(0);
    const variableBody = parse(variableRun.stdout);
    expect(variableBody.rows).toHaveLength(1);
    expect(variableBody.evidence.join(" ")).toContain("--personal --url-secret file:<address> --issuer");
    expect(variableBody.rows?.[0]?.command).toContain(`add --preset ${variable.id} --name <name> --url-secret file:<address> --secret file:<access-token>`);
    expect(variableBody.rows?.[0]?.command).not.toContain("--url ");
    expect(variableBody.rows?.[0]?.endpoint).toBeUndefined();
    expect(variableBody.evidence.some((line) => line.startsWith("endpoint:"))).toBe(false);
    expect(variableBody.evidence.join(" ")).toContain("--personal --url-secret file:<address> --issuer");
    expect(variableBody.evidence.join(" ")).not.toContain("--personal --url ");
    expect(requests).toBe(before);
  });

  it("refuses an unknown option id before calling a remote target and never echoes raw input", async () => {
    const before = requests;
    const raw = "bogus-secret-input";
    const result = await cli(f, ["connector", "list", raw, "--target", "lab"]);
    expect(result.code).toBe(2);
    expect(requests).toBe(before);
    expect(result.stdout).toMatch(/^BLOCKED +Unknown connector option/);
    expect(result.stdout).not.toContain(raw);
    expect(result.stdout).toContain("Next      agent-core connector list");
  });

  it("reads live counts from --target, says tools available (never connected), ignores unknown future IDs and marks missing newer items unknown", async () => {
    respond = () => ({
      status: 200,
      body: JSON.stringify({
        state: "on",
        items: [
          { id: fixed.id, configured: 2, available: 1 },
          { id: variable.id, configured: 1, available: 0 },
          { id: "future-vendor", configured: 4, available: 4 },
        ],
      }),
    });
    const result = await cli(f, ["connector", "list", "--target", "lab", "--json"]);
    expect(result.code, result.stderr).toBe(0);
    const body = parse(result.stdout);
    expect(body.state).toBe("OK");
    expect(body.answer).toContain("on lab");
    expect(body.answer).toContain("2 services configured, 1 with tools available");
    expect(body.answer.toLowerCase()).not.toContain("connected");
    expect(body.evidence.find((line) => line.startsWith(`${fixed.id} · `))).toContain("2 configured, 1 with tools available");
    expect(body.evidence.every((line) => !line.includes(" · connected · "))).toBe(true);
    expect(result.stdout).not.toContain("future-vendor");
    expect(result.stdout).not.toContain(bearer);
    const byId = new Map((body.rows ?? []).map((row) => [row.id, row]));
    expect(byId.get(fixed.id)).toMatchObject({ status: "on", configured: 2, available: 1 });
    expect(byId.get(variable.id)).toMatchObject({ status: "on", configured: 1, available: 0 });
    expect(byId.get(omitted.id)).toMatchObject({ status: "unknown", configured: null, available: null });
  });

  it.each([
    ["connectors off", 200, JSON.stringify({ state: "off", items: [] }), "off", "connectors off"],
    ["status unavailable", 200, JSON.stringify({ state: "unavailable", items: [] }), "unavailable", "status unavailable"],
    ["older engine 404", 404, JSON.stringify({ error: "not-found" }), "unavailable", "status unavailable (older engine)"],
  ])("keeps setup options visible with ATTENTION when the engine reports %s", async (_label, status, bodyText, rowStatus, snippet) => {
    respond = () => ({ status, body: bodyText });
    const result = await cli(f, ["connector", "list", fixed.id, "--target", "lab", "--json"]);
    expect(result.code, result.stderr).toBe(1);
    const body = parse(result.stdout);
    expect(body.state).toBe("ATTENTION");
    expect(body.answer).toContain(snippet);
    expect(body.rows?.[0]).toMatchObject({ id: fixed.id, status: rowStatus, configured: null, available: null });
    expect(body.rows?.[0]?.command).toContain(`--preset ${fixed.id}`);
  });

  it("reports ERROR reply-invalid on malformed engine JSON and BLOCKED on 401 without leaking the bearer", async () => {
    respond = () => ({ status: 200, body: JSON.stringify({ state: "on", items: "bad", extra: "secret-text" }) });
    const bad = await cli(f, ["connector", "list", "--target", "lab"]);
    expect(bad.code).toBe(3);
    expect(bad.stdout).toMatch(/^ERROR +The engine answered 200: reply-invalid/);
    expect(bad.stdout).not.toContain("secret-text");

    respond = () => ({ status: 401, body: JSON.stringify({ error: "unauthorized" }) });
    const denied = await cli(f, ["connector", "list", "--target", "lab"]);
    expect(denied.code).toBe(2);
    expect(denied.stdout).toMatch(/^BLOCKED +The engine answered 401: unauthorized/);
    expect(denied.stdout + denied.stderr).not.toContain(bearer);
  });

  it("refuses a non-remote target, and works offline inside the image while refusing --target there", async () => {
    const workspace = await cli(f, ["connector", "list", "--target", "test"]);
    expect(workspace.code).toBe(2);
    expect(workspace.stdout).toContain("connector list is not available on the workspace driver");

    const image = { AGENT_CORE_CLI_IMAGE: "1", AGENT_CORE_TEAM: "ledger" };
    const offline = await cli(f, ["connector", "list"], { env: image });
    expect(offline.code).toBe(0);
    expect(offline.stdout).toMatch(/^OK +\d+ connector setup options · status unknown/);

    const targeted = await cli(f, ["connector", "list", "--target", "lab"], { env: image });
    expect(targeted.code).toBe(64);
    expect(targeted.stderr).toContain("inside the image agent-core acts only on its own service");
  });
});

it("sends just a zone to the remote operator preview and never treats missing live results as zero impact", async () => {
  const args = ["connector", "preview", "--target", "lab", "--zone", "shared", "--connectors", "catalog,notes",
    "--groups", "jira,github", "--public", "--rooms", "thread", "--memory", "--sandbox", "--json"];
  const row = { agentId: "example", reason: "connector-zone-mixed", memoryBlocked: false, blockedTools: ["rocketchat_room_read"] };
  respond = () => ({ status: 200, body: JSON.stringify({ checkedAgents: 2, affectedAgents: [row] }) });
  const result = await cli(f, args);
  expect(result.code, result.stderr).toBe(1);
  expect(candidate).toEqual({ name: "shared", connectors: ["catalog", "notes"], groups: ["jira", "github"], publicTools: true, rooms: "thread", memory: true, sandbox: true });
  const body = parse(result.stdout);
  expect(body.answer).toContain("1 of 2");
  expect(body).toMatchObject({
    state: "ATTENTION", rows: [row], plan: null,
    counts: { checkedAgents: 2, affectedAgents: 1, affectedAgentsTruncated: 0 },
  });
  const before = requests;
  expect((await cli(f, [...args, "--apply", "--yes"])).code).toBe(64);
  expect(requests).toBe(before);
  respond = () => ({ status: 200, body: JSON.stringify({ checkedAgents: 0, affectedAgents: [] }) });
  expect((await cli(f, args)).code).toBe(0);
  respond = () => ({ status: 200, body: JSON.stringify({ affectedAgents: [] }) });
  expect((await cli(f, args)).code).toBe(3);
  respond = () => ({ status: 503, body: JSON.stringify({ error: "zone-preview-unavailable" }) });
  const unavailable = await cli(f, args);
  expect([unavailable.code, parse(unavailable.stdout).state]).toEqual([3, "ERROR"]);
  expect(unavailable.stdout).toContain("zone-preview-unavailable");
});
