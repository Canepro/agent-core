import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { connectorToolId } from "../connectors/tool-id.ts";
import { bearerDigest } from "../consumers/admin-token.ts";
import { createSeatSourceConsumer } from "../consumers/seat-source.ts";
import { adminCatalogueRoute, parseModelRoutes, type RouteCatalogue } from "../model-catalogue.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { SEAT_CONNECTOR_DEFINITIONS_PATH, SEAT_HEAD_PATH, SEAT_REPORT_PATH } from "../seats/transport.ts";
import { seal } from "../secrets/types.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { skillsSource } from "../test/skills-source.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import type { TokenConnectors } from "../token-agent/connectors.ts";
import { type HostParts, tokenHost } from "../token-agent/host.ts";
import { parseRegistry } from "../token-agent/model.ts";
import { agentOffer, REPORT_MIN_INTERVAL_MS } from "../token-agent/page-report.ts";
import { pageRegistrySource } from "../token-agent/page-source.ts";
import type { Queryable } from "../token-agent/state.ts";
import { type AdminAppDeps, createAdminApp } from "./http.ts";
import type { AdminStore } from "./store.ts";
import { tokenCache } from "./tokens.ts";

// The two reads an agent form picks from (ADR 0079 section 2), through the real admin listener: the models it may name
// (`GET /v1/admin/routes`) and what it may be given (`GET /v1/admin/agents/offer`), and the offer a host without the
// Agents page reads from its own registry at start-up. Every id, path and value is synthetic.

const root = randomBytes(32).toString("base64url");
const db: Queryable = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: (work) => work(db) };

async function adminGet(path: string, deps: Pick<AdminAppDeps, "routes" | "offer">): Promise<{ status: number; text: string }> {
  const tokens = tokenCache(store, db, {});
  await tokens.refresh();
  const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens, store, db, log: () => undefined, ...deps });
  const response = await app.request(path, { headers: { authorization: `Bearer ${root}` } });
  return { status: response.status, text: await response.text() };
}

describe("the reads an agent form picks from", () => {
  it("lists each enabled route by id, provider, model and data policy, and never its key, key file or address", async () => {
    const keyValue = `sk-or-v1-${"5a".repeat(32)}`;
    const keyFiles = ["/run/secrets/synthetic-route-a.key", "/run/secrets/synthetic-route-b.key", "/run/secrets/synthetic-route-c.key"];
    const address = "http://10.0.0.5:8000/v1";
    const document = parseModelRoutes({ version: 3, routes: [
      { id: "openrouter/synthetic-a", provider: "openrouter", modelId: "synthetic-a", class: "priced", apiKeyFile: keyFiles[0], prices: { input: "1", cachedInput: "0.1", output: "2" }, dailyCapUsd: "5" },
      { id: "vllm/synthetic-b", provider: "vllm", modelId: "synthetic-b", class: "local", url: address, plainHttp: address, dataPolicy: { class: "operator-local" }, apiKeyFile: keyFiles[1] },
      { id: "vllm/synthetic-c", provider: "vllm", modelId: "synthetic-c", class: "local", url: address, plainHttp: address, dataPolicy: { class: "operator-local" }, apiKeyFile: keyFiles[2], enabled: false },
    ] }, "TOKEN_AGENT_MODEL_ROUTES");
    // A route's settings carry a key field (config.ts ModelSettings `apiKey`); here it holds a key value.
    // An administrator's route on the same model as the file's first: its own id, and no key slot detail in the read.
    const adminRoute = adminCatalogueRoute({ id: "openrouter/synthetic-a", provider: "openrouter", modelId: "synthetic-a", class: "unmetered", dailyCallCap: 10 }, "@acme/synthetic-a", { providerId: "acme", keySlot: "acme:0123456789abcdef0123456789abcdef:feedfacefeedface", adminDayCalls: 250 });
    const catalogue: RouteCatalogue = { ...document, routes: [...document.routes.map((route, n) => n === 0 ? { ...route, model: { ...route.model, apiKey: keyValue } } : route), adminRoute] };
    expect(JSON.stringify(catalogue)).toContain(keyValue);

    const { status, text } = await adminGet("/v1/admin/routes", { routes: () => catalogue });
    expect(status).toBe(200);
    for (const secret of [keyValue, ...keyFiles, "10.0.0.5", "http", "feedface", "0123456789abcdef"]) expect(text).not.toContain(secret);
    const { items } = JSON.parse(text) as { items: Record<string, unknown>[] };
    expect(items.map(({ dataPolicySummary, ...rest }) => ({ ...rest, summarized: typeof dataPolicySummary === "string" }))).toEqual([
      { id: "openrouter/synthetic-a", provider: "openrouter", model: "synthetic-a", owner: "file", summarized: true },
      { id: "vllm/synthetic-b", provider: "vllm", model: "synthetic-b", dataPolicyClass: "operator-local", owner: "file", summarized: true },
      { id: "@acme/synthetic-a", provider: "@acme", model: "synthetic-a", owner: "admin", kind: "openrouter", summarized: true },
    ]);
  });

  it("offers an administrator the catalogue the Agents page report sends at its newest contract, a subset to an older page, and no internet without a runner report", async () => {
    // The operator approves two connector tools; the server then changes `lookup`'s listing, so it still stands approved
    // but is withheld until re-approved, while `search` stays open.
    const fixture = await connectorFixture("lookup", ["search"]);
    // A deployment's skills source: one skill this host can run with commands, one with docs, one whose need no engine has.
    const { team, dir } = await skillsSource(tokenTestTeam(["github_search_code"]), {
      "commands-skill": ["needs: commands"], "docs-skill": ["needs: docs", "needs-better-with: telepathy"], "teleport-skill": ["needs: teleport"],
    });
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    try {
      expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
      for (const tool of ["lookup", "search"]) expect(await fixture.command("approve", "--name", "catalog", "--tool", tool, "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
      expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
      const agents: string[] = [];
      const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
      fixture.listed.set("lookup", { _meta: { "io.example/label": "synthetic display label" } });
      await connectors.runtime.relist();
      const lookup = connectorToolId("catalog", "lookup"), search = connectorToolId("catalog", "search");

      const engineId = "engine-synthetic-1";
      const origin = "https://page.invalid";
      interface Catalogue { tools: string[]; toolEntries: { id: string; state?: string }[]; skillsCommit: string; skills: string[]; skillEntries?: { id: string; state: string; reason?: string; uses: string[] }[] }
      const reports: { contractVersion: string; catalogue: Catalogue }[] = [];
      // The page holds no agent record and stores every listing. It takes 1.5.0 after the first, legacy report, and
      // 1.9.0, the newest, from the 1.5.0 one on.
      const transport = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const target = new URL(input instanceof Request ? input.url : input.toString());
        if (target.pathname === SEAT_HEAD_PATH) {
          const requestId = new Headers(init?.headers).get("x-request-id") ?? "";
          return Response.json({ contractVersion: "1.1.0", requestId, engineId, seatId: target.searchParams.get("seat"), seatState: "claimed", kind: "head", headVersion: 0, version: 0, digest: null });
        }
        if (target.pathname.endsWith(SEAT_CONNECTOR_DEFINITIONS_PATH)) return Response.json({ success: true, status: "committed" });
        if (target.pathname !== SEAT_REPORT_PATH) return new Response(null, { status: 404 });
        const report = JSON.parse(await new Response(init?.body).text()) as (typeof reports)[number];
        reports.push(report);
        return Response.json({ success: true, acceptedReportVersions: report.contractVersion === "1.2.0" ? ["1.2.0", "1.5.0"] : ["1.2.0", "1.5.0", "1.9.0"], heads: [] });
      };
      // A free seat holding the github group widens the catalogue; Files, commands up to `ask` and the browser are on.
      const bindings = parseRegistry({
        agents: [{
          agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
          tokenFile: "/run/secrets/alpha",
        }],
        freeSeats: [{ seatId: "delta", botUserId: "bot-delta", credentialGroups: ["github"] }],
        pageComputer: "ask",
        pageBrowser: "allow",
      });
      const log = () => undefined;
      const token = seal("synthetic-engine-bearer-0123456789");
      const source = pageRegistrySource({
        bindings, client: createSeatSourceConsumer({ workspaceUrl: origin, boundWorkspaceOrigin: origin, engineId, token, transport }),
        engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"], connectors,
        filesEnabled: true, commandsEnabled: true, browserAvailable: () => true, browserRunner: { reachable: () => true, ready: () => true }, internet: { mode: "allow-list", hosts: ["docs.example.test"], revision: "synthetic-revision" }, refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 60, log }),
      });
      await source.initial();
      // The first report goes at 1.2.0 and its answer brings 1.5.0 at once; the next, past the report interval, 1.9.0.
      await source.report(() => ({ listening: true, agents: [] }));
      skew += 2 * REPORT_MIN_INTERVAL_MS + 1;
      await source.report(() => ({ listening: true, agents: [] }));
      const sent = (version: string): Catalogue => reports.find((one) => one.contractVersion === version)?.catalogue ?? { tools: [`no-${version}-report`], toolEntries: [], skillsCommit: "", skills: [] };

      // The offer is served from the page source the host runs, as main.ts wires it. The internet ceiling is in no report.
      const { status, text } = await adminGet("/v1/admin/agents/offer", { offer: source.offer });
      const offer = JSON.parse(text) as Catalogue & { internet: unknown };
      const newest = sent("1.9.0");
      expect([status, offer]).toEqual([200, {
        tools: newest.tools, toolEntries: newest.toolEntries, skillsCommit: newest.skillsCommit, skills: newest.skills, skillEntries: newest.skillEntries,
        internet: { mode: "none" },
        sealedBody: ["aes-256-gcm-v1"],
      }]);
      // Each skill with its state on this engine, why, and what it uses; the commit names the source it was read from.
      expect([offer.skillsCommit.length > 0, offer.skillEntries?.map(({ id, state, reason, uses }) => ({ id, state, reason, uses }))]).toEqual([true, [
        { id: "commands-skill", state: "ready", reason: undefined, uses: ["commands"] },
        { id: "docs-skill", state: "ready", reason: "Ignores telepathy, which this engine does not offer.", uses: ["docs"] },
        { id: "teleport-skill", state: "greyed", reason: "Needs teleport, which this engine does not offer.", uses: [] },
      ]]);
      expect(offer.tools).toEqual(expect.arrayContaining(["github_search_code", "workspace_files", "workspace_commands", "workspace_browser", search, lookup]));
      expect(offer.tools).not.toContain("workspace_commands_unasked");
      // From 1.6.0 the withheld tool stays, marked; below it only the open one; at 1.2.0 no connector tool at all.
      expect([offer.toolEntries.find((entry) => entry.id === search)?.state, offer.toolEntries.find((entry) => entry.id === lookup)?.state]).toEqual([undefined, "needs-reapproval"]);
      expect([sent("1.5.0").tools.includes(search), sent("1.5.0").tools.includes(lookup), sent("1.2.0").tools.includes(search), sent("1.2.0").tools.includes(lookup)]).toEqual([true, false, false, false]);
      // What an older page is sent stays within the offer.
      for (const version of ["1.5.0", "1.2.0"]) expect(offer.tools).toEqual(expect.arrayContaining(sent(version).tools));
      // An older page is sent the same skills, without the 1.9.0 entries.
      expect([sent("1.5.0").skills, sent("1.5.0").skillEntries]).toEqual([offer.skills, undefined]);
    } finally {
      clock.mockRestore();
      await fixture.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("offers the file's commands and browser from start-up on a host without the Agents page", () => {
    // Read from the host's registry as main.ts does without the page, before any reload.
    const registry = parseRegistry({
      agents: [{
        agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "draft", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
        tokenFile: "/run/secrets/alpha",
      }],
      pageComputer: "ask",
      pageBrowser: "allow",
    });
    const host = tokenHost({ log: () => undefined } as unknown as HostParts, registry, () => { throw new Error("no token is read"); });
    expect([host.registry().pageComputer, host.registry().pageBrowser]).toEqual(["ask", "allow"]);
    const offer = agentOffer({ bindings: host.registry(), team: tokenTestTeam(), githubMode: "token", filesEnabled: true, commandsEnabled: true, browserAvailable: () => true });
    expect(offer.tools).toEqual(expect.arrayContaining(["workspace_commands", "workspace_browser"]));
    expect(offer.internet).toEqual({ mode: "none" });
  });
});
