import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminAgents } from "../../service/admin/agent-documents.ts";
import { agentTokens } from "../../service/admin/agent-token.ts";
import { adminCoordinator, type Coordinator } from "../../service/admin/coordinator.ts";
import { createAdminApp, defaultAdminLimits, listenAdmin } from "../../service/admin/http.ts";
import { adminKeys } from "../../service/admin/secrets.ts";
import { mintToken, postgresAdminStore } from "../../service/admin/store.ts";
import { tokenCache } from "../../service/admin/tokens.ts";
import { agentFields, completeAgent } from "../../service/admin-client/agent-fields.ts";
import { shapes } from "../../service/admin-client/agent-views.ts";
import { agentsApi, writeProblem } from "../../service/admin-client/agents.ts";
import { type AdminClient, AdminError } from "../../service/admin-client/client.ts";
import { loadConfig } from "../../service/config.ts";
import { bearerDigest } from "../../service/consumers/admin-token.ts";
import { reveal } from "../../service/secrets/reveal.ts";
import { skillsSource } from "../../service/test/skills-source.ts";
import { fakeRocketChat, tokenTestTeam } from "../../service/test/token-agent.ts";
import { agentIds } from "../../service/token-agent/agent-ids.ts";
import { agentState } from "../../service/token-agent/agent-state.ts";
import { parseRegistry } from "../../service/token-agent/model.ts";
import { agentOffer } from "../../service/token-agent/page-report.ts";
import { postgresPlaceStore } from "../../service/token-agent/place-store.ts";
import { placeAdmission } from "../../service/token-agent/places.ts";
import { cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

// The agents group as the real CLI process over the remote driver: one paired lifecycle test against the real admin
// routes, Postgres stores and fake Rocket.Chat (skipped without AGENT_CORE_TEST_DATABASE_URL), plus a fake listener
// only for malformed replies, client-side pre-write refusals, the change bodies the CLI builds and a held-agent
// list. Synthetic tokens only.

const dbUrl = process.env["AGENT_CORE_TEST_DATABASE_URL"];
const pool = dbUrl === undefined ? undefined : new pg.Pool({ connectionString: dbUrl, max: 4 });
const bearer = randomBytes(32).toString("base64url"), botToken = randomBytes(32).toString("base64url");
const commit = "c".repeat(40);
const skills = ["ldap-lookup", "ldap-unlock"];
const offer = { tools: ["docs_search"], toolEntries: [{ id: "docs_search", name: "Search", effect: "read" }], internet: { mode: "none" },
  skillsCommit: commit, skills, skillEntries: skills.map((id) => ({ id, name: id, summary: "", state: "ready", uses: [] })) };
const route = { id: "demo/family/model", provider: "demo", model: "family/model", dataPolicySummary: "Local processing." };
const policy = { mode: "named_approvers", approverUserIds: ["reviewer"], computer: "ask", computerRoomIds: ["room-a"] };
const twin = {
  id: "twin", source: "admin", revision: 4, token: "set", custody: "sealed-db",
  agent: { agent: { agentId: "twin", userId: "bot-twin", approvalPolicy: policy, roomScope: { mode: "channels_and_dm", roomIds: ["room-hidden-1"] } },
    profile: { instructions: "instructions-hidden", model: { provider: "openrouter", id: "example/model~v2" }, tools: ["docs_search"], skills: { commit, ids: ["ldap-unlock"] } } },
};
interface Seen { method: string; url: string; auth: string; ifMatch: string; body: string }
let f: Fixture, server: Server, seen: Seen[] = [];
/** One test's replies in place of the defaults, by `GET <path>` or `<method> <path> dry|real`. */
let replies: Record<string, [number, unknown]> = {};
/** The engine's dry run and write of a change to twin, for the tests that send one. */
const patchTwin: Record<string, [number, unknown]> = {
  "PATCH /v1/admin/agents/twin dry": [200, { ok: true, applied: false, revision: 4, change: "narrows" }],
  "PATCH /v1/admin/agents/twin real": [200, { ok: true, applied: true, revision: 5, change: "narrows", auditId: "audit-2" }],
};
const schemas: string[] = [], dirs: string[] = [], closers: (() => Promise<void>)[] = [];

const answers = (method: string, path: string, dryRun: boolean): [number, unknown] => {
  const replaced = replies[method === "GET" ? `GET ${path}` : `${method} ${path} ${dryRun ? "dry" : "real"}`];
  if (replaced !== undefined) return replaced;
  if (method === "GET" && path === "/v1/admin/agents/offer") return [200, offer];
  if (method === "GET" && path === "/v1/admin/routes") return [200, { items: [route, { id: "demo/other", provider: "demo", model: "other" }] }];
  if (method === "GET" && path === "/v1/admin/agents") return [200, { items: [twin, { id: "buddy", source: "page", held: "seat-collision" }] }];
  if (method === "GET" && path === "/v1/admin/agents/twin") return [200, twin];
  if (method === "POST" && path === "/v1/admin/agents") return dryRun ? [200, { ok: true, applied: false, revision: 0, change: "widens" }] : [201, { ok: true, applied: true, revision: 1, change: "widens", auditId: "audit-1" }];
  return [404, { error: "not-found" }];
};

const run = (args: string[]) => cli(f, args).then((result) => ({ ...result, out: result.stdout + result.stderr }));
const secretFile = (name: string, value: string, mode = 0o600): string => {
  const path = join(f.root, name);
  writeFileSync(path, `${value}\n`, { mode });
  chmodSync(path, mode);
  return path;
};

beforeAll(async () => {
  f = fixture();
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://admin.invalid");
      seen.push({ method: request.method ?? "", url: request.url ?? "", auth: request.headers.authorization ?? "", ifMatch: request.headers["if-match"] ?? "", body });
      const [status, reply] = answers(request.method ?? "", url.pathname, url.searchParams.get("dryRun") === "true");
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const added = await run(["self", "targets", "add", "staging", "--team", "ledger", "--driver", "remote", "--admin", origin, "--token-file", secretFile("bearer", bearer), "--apply", "--yes"]);
  expect(added.code).toBe(0);
});
afterAll(async () => {
  for (const close of closers) await close();
  await new Promise((done) => server.close(done));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  cleanup(f);
  if (pool === undefined) return;
  for (const schema of schemas) await pool.query(`drop schema if exists "${schema}" cascade`);
  await pool.end();
});
beforeEach(() => { seen = []; replies = {}; });

describe("the agents group over the remote driver", () => {
  it.skipIf(pool === undefined)("creates, lists, shows, changes and removes an admin agent through the real admin routes", async () => {
    const db = pool!;
    const schema = `agents_cli_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    schemas.push(schema);
    await db.query(`create schema "${schema}"`);
    const dir = mkdtempSync(join(tmpdir(), "cli-admin-"));
    dirs.push(dir);
    const root = randomBytes(32).toString("base64url");
    const put = (name: string, text: string): string => { const path = join(dir, name); writeFileSync(path, text, { mode: 0o600 }); chmodSync(path, 0o600); return path; };
    const keys = adminKeys({ TOKEN_AGENT_ADMIN_MODE: "hybrid", TOKEN_AGENT_ADMIN_TOKEN_FILE: put("root", root),
      TOKEN_AGENT_ADMIN_KEK_FILE: put("kek", JSON.stringify({ activeKeyId: "k1", keys: { k1: randomBytes(32).toString("base64") } })) }, undefined);
    const store = postgresAdminStore(db, schema);
    await store.init();
    const places = postgresPlaceStore(db, schema);
    await places.init();
    const ids = agentIds(db, schema, agentState(db, schema, {}));
    const peerToken = randomBytes(24).toString("base64url"), twinToken = randomBytes(24).toString("base64url");
    const rc = fakeRocketChat([
      { id: "bot-peer", username: "peer-bot", token: peerToken, type: "bot" },
      { id: "bot-twin", username: "twin-bot", token: twinToken, type: "bot" },
    ]);
    const { team, dir: skillsDir } = await skillsSource(tokenTestTeam(), { "ldap-lookup": [], "ldap-unlock": [], "docs-ready": ["needs: docs"], "commands-skill": ["needs: commands"] });
    dirs.push(skillsDir);
    const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });
    const offer = () => agentOffer({ bindings: parseRegistry({ agents: [] }), team, githubMode: "token" });
    const agents = adminAgents({
      db, store, settings: { team, config }, places, ids, log: () => undefined, sharesToken: () => false,
      tokens: agentTokens({ schema, keys, dir: undefined, rcUrl: "https://rc.test.invalid", fetch: rc.fetch, allowedBotRoles: ["bot"] }),
      owners: () => ({ file: new Map([["filed", "bot-file"]]), page: new Map([["paged", "bot-page"]]), names: new Map() }),
      admission: placeAdmission(10), freeSeats: () => [], offer,
    });
    await agents.load();
    const coordinator = adminCoordinator({ store, db, documents: agents.specs(), log: () => undefined });
    let afterDryRun: (() => Promise<void>) | undefined, appliedSets = 0;
    const queue: Coordinator = { ...coordinator, change: async (request) => {
      if (request.action === "agent-set" && request.dryRun !== true) appliedSets += 1;
      const result = await coordinator.change(request);
      if (request.action === "agent-set" && request.dryRun === true && afterDryRun !== undefined) {
        const race = afterDryRun;
        afterDryRun = undefined;
        await race();
      }
      return result;
    } };
    agents.connect({ coordinator: queue, rejoin: async () => { await agents.refresh(); return { outcome: "applied" }; } });
    await coordinator.start();
    const tokens = tokenCache(store, db, {});
    const minted = await mintToken(db, schema, { label: "cli", scopes: ["operator:admin"], actorId: "root", auditId: randomUUID() });
    if (minted.replayed) throw new Error("replayed");
    const opToken = reveal(minted.token);
    await tokens.refresh();
    const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens, store, db, log: () => undefined, limits: defaultAdminLimits, coordinator: () => coordinator, offer, agents: () => agents });
    const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, () => undefined);
    closers.push(() => listener.close());
    const realOrigin = `http://127.0.0.1:${String(listener.port)}`;
    const apiCall = (path: string, init: { method?: string; body?: string; ifMatch?: string } = {}) =>
      fetch(`${realOrigin}/v1/admin${path}`, { method: init.method ?? "GET", headers: { authorization: `Bearer ${opToken}`, ...(init.ifMatch === undefined ? {} : { "if-match": init.ifMatch }) }, ...(init.body === undefined ? {} : { body: init.body }) });
    const apiJson = (path: string): Promise<Record<string, unknown>> => apiCall(path).then((res) => res.json() as Promise<Record<string, unknown>>);

    // Seed a healthy peer admin agent, then point a real CLI target at this listener.
    expect((await apiCall("/agents", { method: "POST", body: JSON.stringify({ agent: { agentId: "peer", userId: "bot-peer", roomScope: { mode: "channels_only", roomIds: ["room-hidden-peer"] } }, profile: { model: { provider: "openrouter", id: "example/model" }, tools: ["docs_search"] }, token: { custody: "sealed-db", value: peerToken } }) })).status).toBe(201);
    expect((await run(["self", "targets", "add", "real", "--team", "ledger", "--driver", "remote", "--admin", realOrigin, "--token-file", secretFile("op-bearer", opToken), "--apply", "--yes"])).code).toBe(0);

    // 1. Combine --rooms with a file naming `example/model~v2`: plan leaves the agent absent, then apply creates it.
    const twinFile = secretFile("real-twin.json", JSON.stringify({
      agent: { userId: "bot-twin" },
      profile: { instructions: "instructions-hidden", model: { provider: "openrouter", id: "example/model~v2" }, tools: ["docs_search"] },
    }));
    const createArgs = ["agents", "create", "twin", "--file", twinFile, "--rooms", "room-hidden-1",
      "--skills", "ldap-lookup,ldap-unlock", "--bot-token-file", secretFile("real-bot", twinToken), "--target", "real"];
    const createPlan = await run(createArgs);
    expect(createPlan.code).toBe(0);
    expect(createPlan.stdout).toMatch(/^OK +Plan only, nothing changed: create agent twin on real/);
    expect(createPlan.stdout).toContain(`skills: ldap-lookup, ldap-unlock at ${team.skills!.commit.slice(0, 7)}`);
    expect(createPlan.stdout).toContain("engine dry run: widens change, revision 0");
    expect((await apiCall("/agents/twin")).status).toBe(404);
    const created = await run([...createArgs, "--apply", "--yes"]);
    expect(created.code).toBe(0);
    expect(created.stdout).toMatch(/^OK +Created agent twin on real/);
    expect(created.stdout).toContain("widens change, revision 1");
    expect(await apiJson("/agents/twin")).toMatchObject({
      agent: { agent: { roomScope: { mode: "channels_and_dm", roomIds: ["room-hidden-1"], onlyListedRooms: true } } },
    });
    expect(created.stdout).toMatch(/audit [0-9a-f-]{36}/);

    // 2. List includes the healthy peer agent alongside the `~` model agent and external owners.
    const listed = await run(["agents", "list", "--target", "real"]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("4 agents on real");
    expect(listed.stdout).toContain("peer: Configured.");
    expect(listed.stdout).toContain("twin: Configured.");

    // 3. Show reads the real admin agent with its `~` model id and counts only.
    const shown = await run(["agents", "show", "twin", "--json", "--target", "real"]);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ state: "OK", rows: [{ id: "twin", source: "admin", revision: 1, token: "set", bot: "bot-twin", model: "openrouter/example/model~v2", rooms: 1, tools: ["docs_search"], skills: ["ldap-lookup", "ldap-unlock"] }] });

    // 4. Set narrows skills from revision 1 to revision 2.
    const changed = await run(["agents", "set", "twin", "--skills", "ldap-unlock", "--target", "real", "--apply", "--yes"]);
    expect(changed.code).toBe(0);
    expect(changed.stdout).toMatch(/^OK +Changed agent twin on real/);
    expect(changed.stdout).toContain("narrows change, revision 2");

    // 5. A concurrent write between dry run and apply makes the CLI's apply fail 409 revision-conflict without retrying.
    appliedSets = 0;
    afterDryRun = async () => {
      const raced = await apiCall("/agents/twin", { method: "PATCH", ifMatch: "\"rev-2\"", body: JSON.stringify({ agent: { status: "disabled" } }) });
      expect(raced.status).toBe(200);
    };
    const stale = await run(["agents", "set", "twin", "--skills", "ldap-lookup,ldap-unlock", "--target", "real", "--apply", "--yes"]);
    expect(stale.code).toBe(2);
    expect(stale.stdout).toMatch(/^BLOCKED +The engine answered 409: revision-conflict\. The agent changed since it was read\. Open it again and check your change\./);
    expect(appliedSets).toBe(2);
    expect(await apiJson("/agents/twin")).toMatchObject({ revision: 3, agent: { profile: { skills: { ids: ["ldap-unlock"] } } } });

    // 6. File-owned and page-owned agents are refused on the real routes and write refused audit rows even on dry run.
    const fileRefused = await run(["agents", "set", "filed", "--skills", "ldap-unlock", "--target", "real", "--apply", "--yes"]);
    expect(fileRefused.code).toBe(2);
    expect(fileRefused.stdout).toMatch(/^BLOCKED +The engine answered 409: agent-owned-by-file\. The operator manages this agent in the registry file\./);
    const pageRefused = await run(["agents", "set", "paged", "--skills", "ldap-unlock", "--target", "real", "--apply", "--yes"]);
    expect(pageRefused.code).toBe(2);
    expect(pageRefused.stdout).toMatch(/^BLOCKED +The engine answered 409: agent-owned-by-page\. The owner manages this agent on the Agents page\./);
    const refusedAudits = await db.query<{ target_key: string; outcome: string; reason_code: string }>(
      `select target_key, outcome, reason_code from "${schema}".admin_audit_events where target_namespace = 'agent' and target_key in ('filed', 'paged') order by at, target_key`,
    );
    expect(refusedAudits.rows).toEqual([
      { target_key: "filed", outcome: "refused", reason_code: "agent-owned-by-file" },
      { target_key: "paged", outcome: "refused", reason_code: "agent-owned-by-page" },
    ]);

    // 7. Remove: plan leaves the agent at revision 3, then apply retires it at revision 4.
    const removePlan = await run(["agents", "remove", "twin", "--target", "real"]);
    expect(removePlan.code).toBe(0);
    expect(removePlan.stdout).toMatch(/^OK +Plan only, nothing changed: remove agent twin on real/);
    expect(removePlan.stdout).toContain("engine dry run: narrows change, revision 3");
    expect(await apiJson("/agents/twin")).not.toHaveProperty("held");
    const removed = await run(["agents", "remove", "twin", "--target", "real", "--apply", "--yes"]);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toMatch(/^OK +Removed agent twin on real/);
    expect(removed.stdout).toContain("narrows change, revision 4");
    expect(await apiJson("/agents/twin")).toMatchObject({ revision: 4, held: "retiring" });

    // 8. K2b: an unrelated CLI edit keeps a temporarily unavailable skill selected without granting its tool, and leaves usable skills ready.
    const missingToolPlan = await run(["agents", "set", "peer", "--tools", "docs_search,docs_read", "--skills", "docs-ready,commands-skill", "--target", "real"]);
    expect(missingToolPlan.code).toBe(0);
    expect(missingToolPlan.stdout).toMatch(/^OK +Plan only, nothing changed: change agent peer on real/);
    expect(missingToolPlan.stdout).toContain("The skill commands-skill will be unavailable for now. Needs Commands: an operator adds a command runner to this engine. The agent will answer everything else meanwhile.");
    expect(missingToolPlan.stdout).not.toContain("Saved");
    expect(missingToolPlan.stdout).not.toContain("The skill docs-ready");
    const withMissingTool = await run(["agents", "set", "peer", "--tools", "docs_search,docs_read", "--skills", "docs-ready,commands-skill", "--target", "real", "--apply", "--yes"]);
    expect(withMissingTool.code).toBe(0);
    expect(withMissingTool.stdout).toMatch(/^OK +Changed agent peer on real/);
    expect(withMissingTool.stdout).toContain("revision 2");
    expect(withMissingTool.stdout).toContain("The skill commands-skill is unavailable for now. Needs Commands: an operator adds a command runner to this engine. The agent answers everything else meanwhile.");
    expect(withMissingTool.stdout).not.toContain("The skill docs-ready");
    const unrelatedEdit = await run(["agents", "set", "peer", "--name", "Peer Renamed", "--target", "real", "--apply", "--yes"]);
    expect(unrelatedEdit.code).toBe(0);
    expect(unrelatedEdit.stdout).toMatch(/^OK +Changed agent peer on real/);
    expect(unrelatedEdit.stdout).toContain("revision 3");
    expect(unrelatedEdit.stdout).toContain("The skill commands-skill is unavailable for now. Needs Commands: an operator adds a command runner to this engine. The agent answers everything else meanwhile.");
    const storedPeer = await apiJson("/agents/peer");
    expect(storedPeer).toMatchObject({
      revision: 3,
      agent: {
        agent: { roomScope: { mode: "channels_only", roomIds: ["room-hidden-peer"] } },
        profile: { name: "Peer Renamed", tools: ["docs_search", "docs_read"], skills: { commit: team.skills!.commit, ids: ["docs-ready", "commands-skill"] } },
      },
    });
    expect(storedPeer).not.toHaveProperty("agent.agent.approvalPolicy.computer");
    const peerShown = await run(["agents", "show", "peer", "--json", "--target", "real"]);
    expect(peerShown.code).toBe(0);
    expect(JSON.parse(peerShown.stdout)).toMatchObject({ state: "OK", rows: [{ id: "peer", revision: 3, tools: ["docs_search", "docs_read"], skills: ["docs-ready", "commands-skill"] }] });
    const peerVerdicts = await apiCall("/agents/peer?dryRun=true", { method: "PATCH", ifMatch: "\"rev-3\"", body: JSON.stringify({ profile: { name: "Peer Check" } }) });
    expect(peerVerdicts.status).toBe(200);
    expect(await peerVerdicts.json() as unknown).toMatchObject({
      ok: true, applied: false, revision: 3,
      skills: [
        { skill: "docs-ready", state: "ready", uses: ["docs"] },
        { skill: "commands-skill", state: "greyed", reason: "Needs Commands: an operator adds a command runner to this engine.", uses: ["commands"] },
      ],
    });

    // No token, instruction text or room id reaches CLI output anywhere in the lifecycle.
    for (const step of [createPlan, created, listed, shown, changed, stale, fileRefused, pageRefused, removePlan, removed, missingToolPlan, withMissingTool, unrelatedEdit, peerShown]) {
      for (const hidden of [opToken, twinToken, peerToken, "instructions-hidden", "room-hidden-1", "room-hidden-peer", "Peer Renamed", "sealed-db"]) {
        expect(step.out).not.toContain(hidden);
      }
    }
  });

  it("sends the same create from flags and a file, plans safe summaries and rejects overlap before any request", async () => {
    const instructions = "private sample", name = "Private display";
    const fields = { agent: { userId: "bot-twin", roomScope: { mode: "channels_only", roomIds: ["room-a"], onlyListedRooms: true },
      askerScope: { mode: "all_except_selected", userIds: ["user-a"] },
      approvalPolicy: { mode: "asker", approverUserIds: [], computer: "ask", computerRoomIds: ["room-a"], browser: "allow" } },
      profile: { name, instructions, model: { provider: "demo", id: "family/model" }, tools: offer.tools, skills: { commit, ids: skills } },
      limits: { running: 1, perHour: 8, perDay: 20 } };
    const args = ["agents", "create", "twin", "--bot-token-file", secretFile("bot", botToken)];
    const flags = ["--bot-user", "bot-twin", "--rooms", "room-a", "--room-mode", "channels_only", "--only-listed-rooms", "on", "--askers", "except:user-a",
      "--model", route.id, "--tools", "docs_search", "--skills", skills.join(","), "--limits", "1,8,20", "--commands", "ask",
      "--command-rooms", "room-a", "--browser", "allow", "--name", name, "--instructions-file", secretFile("text", instructions)];
    const file = ["--file", secretFile("fields.json", JSON.stringify({ ...fields, profile: { ...fields.profile, instructions: instructions + "\n" } }))];
    const expected = { ...fields, agent: { ...fields.agent, agentId: "twin" },
      profile: { ...fields.profile, instructions: instructions + "\n" }, token: { custody: "sealed-db", value: botToken } };
    for (const input of [flags, file]) {
      seen = [];
      const planned = await run([...args, ...input]);
      expect(planned.code).toBe(0);
      expect(seen.filter((r) => r.method === "POST").map((r) => r.url)).toEqual(["/v1/admin/agents?dryRun=true"]);
      for (const line of ["bot user: bot-twin", "rooms: 1", "room mode: channels_only", "askers: except 1", "model: demo/family/model",
        "tools: docs_search", "skills: ldap-lookup, ldap-unlock at ccccccc", "limits: 1 at once, 8 per hour, 20 per day", "commands: ask",
        "command rooms: 1", "browser: allow", "name: 15 characters", "instructions: 15 characters", "engine dry run: widens change, revision 0"]) {
        expect(planned.out.includes(line), line).toBe(true);
      }
      seen = [];
      const applied = await run([...args, ...input, "--apply", "--yes"]);
      expect(applied.code).toBe(0);
      expect(applied.stdout.includes("audit audit-1")).toBe(true);
      const writes = seen.filter((one) => one.method === "POST");
      expect(writes.map((one) => one.url)).toEqual(["/v1/admin/agents?dryRun=true", "/v1/admin/agents"]);
      for (const write of writes) expect(isDeepStrictEqual(JSON.parse(write.body), expected)).toBe(true);
      expect(seen.every((one) => one.auth === `Bearer ${bearer}`)).toBe(true);
      for (const hidden of [bearer, botToken, instructions, name]) expect((planned.out + applied.out).includes(hidden)).toBe(false);
    }
    seen = [];
    const duplicate = await run([...args, ...file, "--browser", "off"]);
    expect([duplicate.code, duplicate.out.includes("--file and --browser both set agent.approvalPolicy.browser."), seen.length]).toEqual([64, true, 0]);
    const defaults = await run([...args, "--bot-user", "bot-twin", "--rooms", "room-a", "--commands", "ask"]);
    for (const line of ["askers: everyone", "room mode: channels_and_dm", "approvers: the asker"]) expect(defaults.out.includes(line), line).toBe(true);
    const sent = JSON.parse(seen.at(-1)?.body ?? "{}") as { agent: { askerScope: unknown } };
    expect(sent.agent.askerScope).toEqual({ mode: "all_users", userIds: [] });
  });

  it("refuses the reserved offer ID before any create request", async () => {
    const result = await run(["agents", "create", "offer", "--skills", "ldap-lookup", "--host-ref"]);
    expect([result.code, result.out.includes("That agent ID is reserved. Choose another."), seen.length]).toEqual([64, true, 0]);
  });

  it("counts instructions as the registry does at the character limit, including the plan", async () => {
    replies = { ...patchTwin };
    const edit = (n: number) => run(["agents", "set", "twin", "--instructions-file", secretFile("instructions", "字".repeat(n) + "\u{20000}")]);
    // The supplementary character takes two UTF-16 units, and the fixture adds a newline.
    const valid = await edit(16381);
    expect(valid.code).toBe(0);
    expect(valid.out.includes("instructions: 16384 characters")).toBe(true);
    seen = [];
    const long = await edit(16382);
    expect([long.code, long.out.includes("Give instructions of 1 to 16,384 characters."), seen.length]).toEqual([64, true, 0]);
  });

  it.each(["any", "file", "none"])("sets command rooms to %s without losing named approvers", async (mode) => {
    replies = { ...patchTwin };
    const file = { agent: { approvalPolicy: { computerRoomIds: null, allowList: null, browser: null } } };
    if (mode === "file") {
      const agent = { ...twin.agent.agent, approvalPolicy: { ...policy, allowList: ["example.invalid"], browser: "allow" } };
      replies = { ...patchTwin, "GET /v1/admin/agents/twin": [200, { ...twin, agent: { ...twin.agent, agent } }] };
    }
    const flags = mode === "file" ? ["--file", secretFile("clear.json", JSON.stringify(file))] : ["--command-rooms", mode === "none" ? "" : "any"];
    const result = await run(["agents", "set", "twin", ...flags]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(mode === "none" ? "command rooms: 0" : "command rooms: any");
    const expected = { mode: "named_approvers", approverUserIds: ["reviewer"], computer: "ask", ...(mode === "none" ? { computerRoomIds: [] } : {}) };
    expect(isDeepStrictEqual(JSON.parse(seen.at(-1)?.body ?? "{}"), { agent: { approvalPolicy: expected } })).toBe(true);
  });

  it.each([
    ["skill-needs-unmet", "capability names", ["the jira connector", "the GitHub command line"], "The chosen skills need capabilities this agent lacks (the jira connector, the GitHub command line)."],
    ["skill-refused", "defect phrases", ["smaller skill files", "a list of what it uses"], "A chosen skill cannot be used as written: it needs smaller skill files, a list of what it uses. Ask its author to fix it, or remove it."],
    ["skill-refused", "no valid defects", [], "A chosen skill cannot be used as written. Ask its author to fix it, or remove it."],
  ] as const)("keeps %s %s through the HTTP client and discards malformed fields", async (error, _kind, valid, sentence) => {
    const fields = [...valid, "x".repeat(81), "bad\nline", "<bad>"];
    replies = { "PATCH /v1/admin/agents/twin dry": [409, { error, fields }] };
    const result = await run(["agents", "set", "twin", "--skills", "ldap-lookup"]);
    expect(result.code).toBe(2);
    expect(result.out).toContain(sentence);
    expect(result.out).not.toMatch(/x{81}|bad\nline|<bad>/);
  });

  it("sends the same internet and browser ask PATCH from CLI flags, a file and shared chat inputs, preserving prior fields and refusing bad lists before any request", async () => {
    const priorPolicy = { ...policy, browser: "ask", internet: "allow-list", allowList: ["docs.example.com"], fullInternetCommandApproval: "conversation", networkedCommandFiles: "conversation" };
    const priorTwin = { ...twin, agent: { ...twin.agent, agent: { ...twin.agent.agent, approvalPolicy: priorPolicy } } };
    replies = { ...patchTwin, "GET /v1/admin/agents/twin": [200, priorTwin] };
    const sitesPath = secretFile("sites.txt", "# Approved docs\nDOCS.Example.COM.  # inline comment\n\n*.Example.org\n");
    const fromFlags = await run(["agents", "set", "twin", "--internet", "approved-sites", "--approved-sites-file", sitesPath, "--browser", "ask"]);
    expect(fromFlags.code).toBe(0);
    expect(fromFlags.out).toContain("internet: approved-sites");
    expect(fromFlags.out).toContain("approved sites: 2");
    expect(fromFlags.out).toContain("browser: ask");
    expect(fromFlags.out).not.toMatch(/docs\.example\.com|example\.org/i);
    const cliBody = JSON.parse(seen.at(-1)?.body ?? "{}") as Record<string, unknown>;
    const sharedBody = completeAgent(
      (await agentFields("twin", false, { internet: "approved-sites", "approved-sites": ["DOCS.Example.COM.", "*.Example.org"], browser: "ask" }, {}, {
        shapes, offer: async () => ({ skillsCommit: commit, skills }), routes: async () => [{ id: route.id }],
      })).body,
      { roomScope: twin.agent.agent.roomScope, approvalPolicy: priorPolicy },
    );
    expect(isDeepStrictEqual(cliBody, sharedBody)).toBe(true);
    expect(cliBody).toEqual({ agent: { approvalPolicy: { ...priorPolicy, allowList: ["docs.example.com", "*.example.org"] } } });

    // Changing only internet keeps Browser Ask and operator sub-settings; browser-only create shares the same internet setting.
    seen = [];
    const onlyInternet = await run(["agents", "set", "twin", "--internet", "public"]);
    expect(onlyInternet.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? "{}")).toEqual({ agent: { approvalPolicy: { ...priorPolicy, internet: "full" } } });
    seen = [];
    const browserOnly = await run(["agents", "create", "twin", "--bot-user", "bot-twin", "--rooms", "room-a", "--browser", "ask", "--internet", "approved-sites", "--approved-sites-file", sitesPath, "--host-ref"]);
    expect(browserOnly.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? "{}")).toMatchObject({
      agent: { approvalPolicy: { mode: "asker", approverUserIds: [], browser: "ask", internet: "allow-list", allowList: ["docs.example.com", "*.example.org"] } },
    });

    // Overlap, invalid host, canonical duplicate, >100 hosts, >64 KiB file, unreadable file and wrong flag name stop before any request.
    seen = [];
    const jsonWithInternet = secretFile("internet.json", JSON.stringify({ agent: { approvalPolicy: { internet: "allow-list", allowList: ["docs.example.com"] } } }));
    const overlapSite = await run(["agents", "set", "twin", "--file", jsonWithInternet, "--approved-sites-file", sitesPath]);
    expect([overlapSite.code, overlapSite.out.includes("--file and --approved-sites-file both set agent.approvalPolicy.allowList.")]).toEqual([64, true]);
    const overlapMode = await run(["agents", "set", "twin", "--file", jsonWithInternet, "--internet", "public"]);
    expect([overlapMode.code, overlapMode.out.includes("--file and --internet both set agent.approvalPolicy.internet.")]).toEqual([64, true]);
    const wrongFlag = await run(["agents", "set", "twin", "--approved-sites", "docs.example.com"]);
    expect([wrongFlag.code, wrongFlag.out.includes("agents set has no --approved-sites")]).toEqual([64, true]);
    const badHost = await run(["agents", "set", "twin", "--approved-sites-file", secretFile("bad-sites.txt", "https://docs.example.com\n")]);
    expect([badHost.code, badHost.out.includes("Give up to 100 distinct public hosts or *.wildcards.")]).toEqual([64, true]);
    const dupHost = await run(["agents", "set", "twin", "--approved-sites-file", secretFile("dup-sites.txt", "Docs.Example.com\ndocs.example.com.\n")]);
    expect(dupHost.code).toBe(64);
    const overLimit = await run(["agents", "set", "twin", "--approved-sites-file", secretFile("many-sites.txt", Array.from({ length: 101 }, (_, i) => `h${i}.example.com`).join("\n"))]);
    expect(overLimit.code).toBe(64);
    const bigFile = await run(["agents", "set", "twin", "--approved-sites-file", secretFile("big-sites.txt", "a".repeat(65 * 1024))]);
    expect([bigFile.code, bigFile.out.includes("is over 64 KiB")]).toEqual([2, true]);
    const missingFile = await run(["agents", "set", "twin", "--approved-sites-file", join(f.root, "missing-sites.txt")]);
    expect([missingFile.code, missingFile.out.includes("Could not read missing-sites.txt")]).toEqual([2, true]);
    expect(seen).toEqual([]);

    // Over-offer refusal on internet stops on dry run without applying.
    replies = { "GET /v1/admin/agents/twin": [200, priorTwin], "PATCH /v1/admin/agents/twin dry": [403, { error: "over-offer", fields: ["internet"] }] };
    const overOffer = await run(["agents", "set", "twin", "--internet", "public", "--apply", "--yes"]);
    expect(overOffer.code).toBe(2);
    expect(overOffer.out).toContain("Ask the operator to review the settings outside the engine's offer (internet).");
    expect(seen.map((r) => r.url)).toEqual(["/v1/admin/agents/twin", "/v1/admin/agents/twin?dryRun=true"]);
  });

  it("changes only the browser in a named approval policy at the revision read", async () => {
    replies = { ...patchTwin };
    const result = await run(["agents", "set", "twin", "--browser", "allow", "--apply", "--yes"]);
    expect(result.code).toBe(0);
    const writes = seen.filter((r) => r.method === "PATCH");
    expect(writes.map((r) => r.ifMatch)).toEqual(['"rev-4"', '"rev-4"']);
    for (const write of writes) expect(isDeepStrictEqual(JSON.parse(write.body), { agent: { approvalPolicy: { ...policy, browser: "allow" } } })).toBe(true);
  });

  it("merges a file and a flag into the current room scope and refuses duplicate inputs before reading it", async () => {
    replies = { ...patchTwin };
    const file = secretFile("edit.json", JSON.stringify({ agent: { approvalPolicy: { browser: "off" } } }));
    const args = ["agents", "set", "twin", "--file", file];
    const duplicate = await run([...args, "--browser", "allow"]);
    expect([duplicate.code, duplicate.out.includes("--browser"), seen.length]).toEqual([64, true, 0]);
    const changeBot = await run(["agents", "set", "twin", "--file", secretFile("bot.json", JSON.stringify({ agent: { userId: "other" } }))]);
    expect([changeBot.code, seen.length]).toEqual([64, 0]);
    const plan = await run([...args, "--rooms", "room-b", "--commands", "off"]);
    expect(plan.code).toBe(0);
    expect(isDeepStrictEqual(JSON.parse(seen.at(-1)?.body ?? "{}"), { agent: { roomScope: { mode: "channels_and_dm", roomIds: ["room-b"], onlyListedRooms: true },
      approvalPolicy: { ...policy, browser: "off", computer: "off" } } })).toBe(true);
    // Clearing rooms on a legacy agent without onlyListedRooms stays restricted instead of widening.
    seen = [];
    const clearRooms = await run(["agents", "set", "twin", "--rooms", ""]);
    expect(clearRooms.code).toBe(0);
    expect(isDeepStrictEqual(JSON.parse(seen.at(-1)?.body ?? "{}"), { agent: { roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: true } } })).toBe(true);
  });

  it("names only valid fields from a refused dry run and never applies it", async () => {
    replies = { "PATCH /v1/admin/agents/twin dry": [403, { error: "over-offer", fields: ["browser", "workspace_commands", "other.path", "bad value"] }] };
    const refused = await run(["agents", "set", "twin", "--browser", "allow", "--apply", "--yes"]);
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("Ask the operator to review the settings outside the engine's offer (browser, workspace_commands).");
    expect(refused.out).not.toMatch(/other\.path|bad value/);
    expect(seen.map((r) => r.url)).toEqual(["/v1/admin/agents/twin", "/v1/admin/agents/twin?dryRun=true"]);
  });

  it.each([
    ["over-offer", "Ask the operator to review the settings outside the engine's offer (browser)."],
    ["internet-not-available", "This server allows no internet for agents."],
    ["internet-above-ceiling", "That internet setting is above what this server allows."],
    ["internet-allow-list-empty", "List at least one approved site for Approved sites."],
    ["internet-host-outside-ceiling", "One or more approved sites are outside what this server allows."],
    ["sealed-secrets-disabled", "This engine cannot store a pasted token. Ask its operator to set up token sealing."],
    ["agent-not-bot", "Choose an active bot account with the roles the engine allows."],
    ["identity-unconfirmed", "The engine could not confirm the bot account with Rocket.Chat. Try again in a moment."],
    ["token-dir-unset", "Ask the operator to configure the bot token folder on the host."],
    ["token-unreadable", "Ask the operator to check the bot token file and its permissions."],
    ["team-mismatch", "Leave the team out. The engine sets it."],
    ["offer-unavailable", "The engine cannot list the available tools and skills right now. Try again in a moment."],
    ["invalid-body", "Check the agent fields and submit the change again."],
    ["operator-token-required", "Only the engine's operator can do that."],
    ["model-route-unavailable", "Choose an available model route."],
    ["name-taken", "Another agent uses that name."],
    ["identity-mismatch", "The token does not match the bot account."],
    ["identity-taken", "Another agent uses that bot account."],
    ["agent-id-taken", "Another agent uses that ID."],
    ["agent-id-reserved", "That agent ID is reserved. Choose another."],
    ["agent-id-retired", "That agent ID has retired. Choose another ID."],
    ["agent-limit-reached", "The engine has reached its agent limit."],
    ["agent-owned-by-file", "The operator manages this agent in the registry file."],
    ["agent-owned-by-page", "The owner manages this agent on the Agents page."],
    ["already-exists", "That agent already exists."],
    ["if-match-required", "Read the agent's revision before changing it."],
    ["revision-conflict", "The agent changed since it was read. Open it again and check your change."],
    ["token-agent-registry-invalid", "Check these agent fields (browser, agent.roomScope.mode)."],
    ["new-code", "The engine refused the agent change."],
  ])("explains %s without repeating unrecognised text", (code, sentence) => {
    expect(writeProblem(code, ["browser", "agent.roomScope.mode", "not a field"])).toBe(sentence);
  });

  it("refuses an unknown skill, a shared token file, an unversioned offer or the admin bearer before any write", async () => {
    // The admin bearer, from its own file or a copy, is never sent as a bot's token: refused before any request.
    for (const own of [join(f.root, "bearer"), secretFile("copy", bearer)]) expect((await run(["agents", "create", "twin", "--bot-token-file", own])).stdout).toMatch(/^BLOCKED +The bot token file: bot-token-is-admin-bearer/);
    expect(seen).toEqual([]);
    const unknown = await run(["agents", "create", "twin", "--skills", "ldap-nope", "--host-ref"]);
    expect(unknown.stdout).toMatch(/^BLOCKED +Not in this deployment's skills: ldap-nope/);
    const shared = await run(["agents", "create", "twin", "--bot-token-file", secretFile("shared", botToken, 0o640)]);
    expect(shared.stdout).toMatch(/^BLOCKED +The bot token file: token-file-not-private/);
    expect(shared.out).not.toContain(botToken);
    replies = { "GET /v1/admin/agents/offer": [200, { ...offer, skillsCommit: "", skills: [], skillEntries: [] }] };
    const unversioned = await run(["agents", "create", "twin", "--skills", "ldap-unlock", "--host-ref"]);
    expect(unversioned.stdout).toContain("give the deployment a skills source first");
    expect(seen.filter((one) => one.method !== "GET")).toEqual([]);
  });

  it("explains why a zero revision blocks changes and removal before sending a write", async () => {
    replies = { "GET /v1/admin/agents/twin": [200, { ...twin, revision: 0 }] };
    for (const args of [["set", "twin", "--host-ref"], ["remove", "twin"]]) {
      const result = await run(["agents", ...args, "--apply", "--yes"]);
      expect(result.code).toBe(2);
      expect(result.stdout).toContain("This agent has no stored revision, so it cannot be changed or removed yet.");
    }
    expect(seen.map((one) => one.method)).toEqual(["GET", "GET"]);
  });

  it("refuses a reply of another shape: never an empty list, a partial agent, a write after a bad dry run or OK after a bad apply", async () => {
    const cases: [string[], string, [number, unknown]][] = [
      [["agents", "list"], "GET /v1/admin/agents", [200, { agents: [] }]],
      [["agents", "list"], "GET /v1/admin/agents", [200, { items: [twin, { id: "ghost" }] }]],
      [["agents", "list"], "GET /v1/admin/agents", [200, { items: [{ ...twin, listening: "false" }] }]],
      [["agents", "show", "twin"], "GET /v1/admin/agents/twin", [200, { ...twin, routeState: 1 }]],
      [["agents", "show", "twin"], "GET /v1/admin/agents/twin", [200, { id: "twin" }]],
      [["agents", "show", "twin"], "GET /v1/admin/agents/twin", [200, { ...twin, agent: {} }]],
      [["agents", "create", "twin", "--skills", "ldap-unlock", "--host-ref"], "GET /v1/admin/agents/offer", [200, {}]],
      [["agents", "create", "twin", "--skills", "ldap-unlock", "--host-ref"], "GET /v1/admin/agents/offer", [200, { ...offer, skillEntries: [{ id: "ldap-unlock" }] }]],
      [["agents", "create", "twin", "--skills", "ldap-unlock", "--host-ref"], "GET /v1/admin/agents/offer", [200, { ...offer, internet: undefined }]],
      [["agents", "create", "twin", "--skills", "ldap-unlock", "--host-ref"], "GET /v1/admin/agents/offer", [200, { ...offer, internet: { mode: "public" } }]],
      [["agents", "create", "twin", "--model", route.id, "--host-ref"], "GET /v1/admin/routes", [200, { items: [{ ...route, provider: undefined }] }]],
      [["agents", "remove", "twin", "--apply", "--yes"], "GET /v1/admin/agents/twin", [200, { ...twin, revision: undefined }]],
      [["agents", "create", "twin", "--host-ref", "--apply", "--yes"], "POST /v1/admin/agents dry", [200, {}]],
      [["agents", "create", "twin", "--host-ref", "--apply", "--yes"], "POST /v1/admin/agents real", [201, { ok: true, applied: false, revision: 1, change: "widens" }]],
    ];
    for (const [args, key, reply] of cases) {
      replies = { [key]: reply };
      seen = [];
      const result = await run(args);
      expect(result.code, key).toBe(3);
      expect(result.stdout, key).toMatch(/^ERROR +The engine answered 20[01]: reply-invalid/);
      if (!key.endsWith(" real")) expect(seen.filter((one) => one.method !== "GET" && !one.url.endsWith("?dryRun=true"))).toEqual([]);
    }
  });

  it("accepts printable ASCII model fields up to 200 characters and refuses empty, overlong, spaced, control or non-ASCII values", async () => {
    const clientFor = (model: { provider: string; id: string }): AdminClient => ({
      origin: "https://admin.invalid",
      holds: () => false,
      get: () => Promise.resolve({ status: 200, body: { ...twin, agent: { ...twin.agent, profile: { ...twin.agent.profile, model } } } as never }),
      write: () => Promise.reject(new Error("unused")),
    });
    const refused = (model: { provider: string; id: string }) =>
      agentsApi(clientFor(model)).show("twin").then(() => "ok", (error: unknown) => error instanceof AdminError ? error.code : String(error));
    for (const id of ["example/model~v2", ".model", "_model", ":model", "-model", "~model", "a.b_c:d-e~f", "org/family/model:v1~beta", "a//b", "/a", "a/", "a".repeat(200)]) {
      expect((await agentsApi(clientFor({ provider: "openrouter", id })).show("twin")).model, id).toBe(`openrouter/${id}`);
    }
    for (const provider of ["openrouter", ".p", "p_1:2-3~4", "a/b", "p".repeat(200)]) {
      expect((await agentsApi(clientFor({ provider, id: "example/model~v2" })).show("twin")).model, provider).toBe(`${provider}/example/model~v2`);
    }
    for (const bad of ["", "a".repeat(201), "example/model v2", "example/model\t2", "example/\x1b[31mred", "example/model\n", "example/model\x7f", "example/modél", "example/\u202emodel"]) {
      expect(await refused({ provider: "openrouter", id: bad }), `id:${bad}`).toBe("reply-invalid");
      expect(await refused({ provider: bad, id: "example/model~v2" }), `provider:${bad}`).toBe("reply-invalid");
    }
  });

  it.each([
    [{ listening: true, routeState: "available" }, 0],
    [{ listening: false, routeState: "available" }, 1],
    [{ routeState: "disabled" }, 1],
    [{ source: "page", listening: false, routeState: "disabled" }, 1],
    [{ listening: true, routeState: "unknown" }, 1],
    [{ routeState: "unavailable" }, 1],
    [{ listening: true }, 1],
    [{ held: "retiring", listening: false, routeState: "disabled" }, 0],
    [{ held: "retired", token: "missing" }, 0],
    [{ token: "unreadable" }, 1],
  ] as const)("reports the same exit class and JSON observations for list and show with %j", async (facts, code) => {
    const live = "source" in facts ? { id: "twin", ...facts } : { ...twin, ...facts };
    replies = { "GET /v1/admin/agents": [200, { items: [live] }], "GET /v1/admin/agents/twin": [200, live] };
    for (const args of [["agents", "list"], ["agents", "show", "twin"]]) {
      const result = await run([...args, "--json"]);
      expect(result.code).toBe(code);
      expect(JSON.parse(result.stdout)).toMatchObject({ state: code === 1 ? "ATTENTION" : "OK", rows: [facts] });
    }
  });

  it("keeps inactive page records at OK but flags an unfamiliar route without losing the list", async () => {
    const page = { id: "buddy", source: "page" };
    replies = { "GET /v1/admin/agents": [200, { items: [page, { ...twin, routeState: "future-state" }] }], "GET /v1/admin/agents/buddy": [200, page] };
    const result = await run(["agents", "list"]);
    expect(result.code).toBe(1);
    const line = "buddy: Managed on the Agents page. Its owner turns it on or off there.";
    expect(result.stdout).toContain(line);
    expect(result.stdout).toContain("The model route status is unknown.");
    expect(result.stdout).not.toContain("future-state");
    const detail = await run(["agents", "show", "buddy"]);
    expect(detail.code).toBe(0);
    expect(detail.stdout).toContain(line);
  });

  it("lists a held agent as attention without printing instructions or room ids", async () => {
    const list = await run(["agents", "list"]);
    expect(list.code).toBe(1);
    expect(list.stdout).toContain("2 agents on staging, 1 held");
    expect(list.stdout).toContain("This agent is on hold. This agent is managed on the Agents page. Ask the operator to check the hold reason.");
    expect(list.stdout).not.toContain("seat-collision");
    const show = await run(["agents", "show", "twin", "--json"]);
    expect(show.code).toBe(0);
    expect(JSON.parse(show.stdout)).toMatchObject({ state: "OK", rows: [{ id: "twin", source: "admin", revision: 4, token: "set", bot: "bot-twin", model: "openrouter/example/model~v2", rooms: 1, tools: ["docs_search"], skills: ["ldap-unlock"] }] });
    for (const output of [list.out, show.out]) for (const hidden of ["instructions-hidden", "room-hidden-1", "sealed-db", bearer]) expect(output).not.toContain(hidden);
  });

  it("keeps writes OK on malformed optional skills, drops untrusted reasons, bounds overflow and omits Saved on dry run", async () => {
    replies = {
      "PATCH /v1/admin/agents/twin dry": [200, { ok: true, applied: false, revision: 4, change: "narrows", skills: "unexpected" }],
      "PATCH /v1/admin/agents/twin real": [200, { ok: true, applied: true, revision: 5, change: "narrows", auditId: "audit-2", skills: "unexpected" }],
    };
    const malformed = await run(["agents", "set", "twin", "--skills", "ldap-unlock", "--apply", "--yes"]);
    expect(malformed.code).toBe(0);
    expect(malformed.stdout).toMatch(/^OK +Changed agent twin on staging/);

    const many = Array.from({ length: 7 }, (_, i) => ({
      skill: `skill-${String(i + 1)}`, state: "greyed",
      reason: i === 0 ? "Click https://evil.example with secret-text" : "Needs Commands: an operator adds a command runner to this engine.",
      uses: ["commands"],
    }));
    replies = {
      "PATCH /v1/admin/agents/twin dry": [200, { ok: true, applied: false, revision: 4, change: "narrows", skills: [null, { skill: "BAD NAME", state: "greyed" }, ...many] }],
      "PATCH /v1/admin/agents/twin real": [200, { ok: true, applied: true, revision: 5, change: "narrows", auditId: "audit-2", skills: [null, { skill: "BAD NAME", state: "greyed" }, ...many] }],
    };
    const dry = await run(["agents", "set", "twin", "--skills", "ldap-unlock"]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).not.toContain("Saved");
    expect(dry.stdout).not.toContain("evil.example");
    expect(dry.stdout).not.toContain("secret-text");
    expect(dry.stdout).toContain("The skill skill-1 will be unavailable for now. Needs a capability this agent does not have right now: an administrator or operator can check what it needs.");
    expect(dry.stdout).toContain("Also unavailable for now (2 more): skill-6, skill-7. An administrator or operator can check their needs.");
    expect(dry.stdout).toContain("The agent will answer everything else meanwhile.");

    const applied = await run(["agents", "set", "twin", "--skills", "ldap-unlock", "--apply", "--yes"]);
    expect(applied.code).toBe(0);
    expect(applied.stdout).not.toContain("evil.example");
    expect(applied.stdout).toContain("The skill skill-1 is unavailable for now. Needs a capability this agent does not have right now: an administrator or operator can check what it needs.");
    expect(applied.stdout).toContain("The skill skill-5 is unavailable for now. Needs Commands: an operator adds a command runner to this engine.");
    expect(applied.stdout).toContain("Also unavailable for now (2 more): skill-6, skill-7. An administrator or operator can check their needs.");
    expect(applied.stdout).toContain("The agent answers everything else meanwhile.");
  });

  it("assigns, unassigns and replaces added skills with preview and confirm, rejects stale or unavailable entries, and keeps list JSON separate", async () => {
    const shaGuide = "a".repeat(64), shaKeep = "b".repeat(64), shaStale = "0".repeat(64);
    const skillsReport = {
      addEnabled: true, commit, healthy: true, teamPinned: false, defaults: [], names: skills,
      agents: [{ id: "twin", selected: ["ldap-unlock"], gone: [], skills: skills.map((skill) => ({ skill, state: "ready", uses: [] })) }],
      added: [
        { name: "guide", sha256: shaGuide, revision: 2, agents: [{ id: "twin", selected: false, state: "ready", uses: [] }] },
        { name: "keep-me", sha256: shaKeep, revision: 1, agents: [{ id: "twin", selected: true, state: "ready", uses: [] }] },
      ],
    };
    const twinWithKeep = { ...twin, agent: { ...twin.agent, addedSkills: [{ name: "keep-me", sha256: shaKeep }] } };
    const twinWithBoth = { ...twin, agent: { ...twin.agent, addedSkills: [{ name: "keep-me", sha256: shaKeep }, { name: "guide", sha256: shaGuide }] } };
    replies = { ...patchTwin, "GET /v1/admin/skills": [200, skillsReport], "GET /v1/admin/agents/twin": [200, twinWithKeep] };

    // skills list --json keeps agent rows and added packages separate.
    const listed = await run(["skills", "list", "--json"]);
    expect(listed.code).toBe(0);
    const listBody = JSON.parse(listed.stdout) as { rows: Record<string, unknown>[]; added: Record<string, unknown>[] };
    expect(listBody.rows.map((row) => row["id"])).toEqual(["twin"]);
    expect(listBody.rows.every((row) => !("sha256" in row))).toBe(true);
    expect(listBody.added).toMatchObject([{ name: "guide", sha256: shaGuide, revision: 2 }, { name: "keep-me", sha256: shaKeep, revision: 1 }]);

    // Assign with preview, decline on TTY without writing, then confirm and apply preserving unrelated assignments.
    seen = [];
    const preview = await run(["agents", "set", "twin", "--add-skill", `guide@${shaGuide}`]);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toMatch(/^OK +Plan only, nothing changed: change agent twin on staging/);
    expect(preview.stdout).toContain(`add skill: guide · SHA-256 ${shaGuide}`);
    expect(preview.stdout).toContain("keep added skills: keep-me");
    expect(seen.filter((r) => r.method === "PATCH").map((r) => r.url)).toEqual(["/v1/admin/agents/twin?dryRun=true"]);
    expect(JSON.parse(seen.at(-1)?.body ?? "{}")).toEqual({ addedSkills: [{ name: "keep-me", sha256: shaKeep }, { name: "guide", sha256: shaGuide }] });

    seen = [];
    const declined = await cli(f, ["agents", "set", "twin", "--add-skill", "guide", "--apply"], { tty: true, input: "n\r" });
    expect(declined.code).toBe(1);
    expect(declined.stdout).toContain("Apply to staging? [y/N]");
    expect(declined.stdout).toContain("ATTENTION Not applied, nothing changed");
    expect(seen.filter((r) => r.method === "PATCH").map((r) => r.url)).toEqual(["/v1/admin/agents/twin?dryRun=true"]);

    seen = [];
    const assigned = await run(["agents", "set", "twin", "--add-skill", "guide", "--apply", "--yes"]);
    expect(assigned.code).toBe(0);
    const assignWrites = seen.filter((r) => r.method === "PATCH");
    expect(assignWrites.map((r) => [r.url, r.ifMatch])).toEqual([["/v1/admin/agents/twin?dryRun=true", '"rev-4"'], ["/v1/admin/agents/twin", '"rev-4"']]);
    for (const write of assignWrites) expect(JSON.parse(write.body)).toEqual({ addedSkills: [{ name: "keep-me", sha256: shaKeep }, { name: "guide", sha256: shaGuide }] });

    // Unassign preserves unrelated assignments; --added-skills explicitly replaces or clears all.
    replies = { ...patchTwin, "GET /v1/admin/skills": [200, skillsReport], "GET /v1/admin/agents/twin": [200, twinWithBoth] };
    seen = [];
    const unassigned = await run(["agents", "set", "twin", "--remove-skill", `keep-me@${shaKeep}`, "--apply", "--yes"]);
    expect(unassigned.code).toBe(0);
    expect(unassigned.stdout).toContain(`remove skill: keep-me · SHA-256 ${shaKeep}`);
    expect(unassigned.stdout).toContain("keep added skills: guide");
    expect(JSON.parse(seen.at(-1)?.body ?? "{}")).toEqual({ addedSkills: [{ name: "guide", sha256: shaGuide }] });

    seen = [];
    const replaced = await run(["agents", "set", "twin", "--added-skills", "guide", "--apply", "--yes"]);
    expect(replaced.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? "{}")).toEqual({ addedSkills: [{ name: "guide", sha256: shaGuide }] });

    seen = [];
    const cleared = await run(["agents", "set", "twin", "--added-skills", "", "--apply", "--yes"]);
    expect(cleared.code).toBe(0);
    expect(JSON.parse(seen.at(-1)?.body ?? "{}")).toEqual({ addedSkills: [] });

    // Stale digests, unavailable or source skills, unassigned removals, owner mismatches and flag overlaps stop before any PATCH.
    for (const [args, match] of [
      [["--add-skill", `guide@${shaStale}`], /stale/],
      [["--remove-skill", `keep-me@${shaStale}`], /stale/],
      [["--add-skill", "missing"], /not available/],
      [["--add-skill", "ldap-lookup"], /--skills/],
      [["--remove-skill", "missing"], /not assigned/],
    ] as const) {
      seen = [];
      const blocked = await run(["agents", "set", "twin", ...args, "--apply", "--yes"]);
      expect(blocked.code, args.join(" ")).toBe(2);
      expect(blocked.out, args.join(" ")).toMatch(match);
      expect(seen.filter((r) => r.method === "PATCH"), args.join(" ")).toEqual([]);
    }

    const withAddedFile = secretFile("added.json", JSON.stringify({ addedSkills: [] }));
    for (const args of [
      ["--add-skill", "guide", "--remove-skill", "guide"],
      ["--added-skills", "guide", "--add-skill", "keep-me"],
      ["--file", withAddedFile, "--add-skill", "guide"],
      ["--add-skill", "guide@not-a-sha"],
    ]) {
      seen = [];
      const bad = await run(["agents", "set", "twin", ...args]);
      expect(bad.code, args.join(" ")).toBe(64);
      expect(seen, args.join(" ")).toEqual([]);
    }

    replies = { ...patchTwin, "GET /v1/admin/skills": [200, skillsReport], "GET /v1/admin/agents/twin": [200, { id: "twin", source: "page" }] };
    seen = [];
    const pageOwned = await run(["agents", "set", "twin", "--add-skill", "guide", "--apply", "--yes"]);
    expect(pageOwned.code).toBe(2);
    expect(pageOwned.out).toContain("Agents page");
    expect(seen.filter((r) => r.method === "PATCH")).toEqual([]);

    replies = {
      "GET /v1/admin/skills": [200, skillsReport], "GET /v1/admin/agents/twin": [200, twinWithKeep],
      "PATCH /v1/admin/agents/twin dry": [409, { error: "skill-not-pinned", fields: ["addedSkills"] }],
    };
    seen = [];
    const serverStale = await run(["agents", "set", "twin", "--add-skill", "guide", "--apply", "--yes"]);
    expect(serverStale.code).toBe(2);
    expect(serverStale.out).toContain("skill-not-pinned");
    expect(serverStale.out).toContain("Check skills list");
    expect(seen.filter((r) => r.method === "PATCH").map((r) => r.url)).toEqual(["/v1/admin/agents/twin?dryRun=true"]);
  });
});
