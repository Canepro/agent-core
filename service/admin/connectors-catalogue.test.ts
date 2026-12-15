import { randomBytes } from "node:crypto";
import { readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { connectorCatalogue } from "../admin-client/connector-catalogue.ts";
import { bearerDigest } from "../consumers/admin-token.ts";
import { readStampedRegistry } from "../connectors/registry.ts";
import { hostAdmissions, mintAdmission, pageAdmissionKey } from "../token-agent/admitted-entries.ts";
import { parseRegistry } from "../token-agent/model.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import type { Queryable } from "../token-agent/state.ts";
import { type AdminAppDeps, createAdminApp } from "./http.ts";
import type { AdminStore } from "./store.ts";
import { tokenCache } from "./tokens.ts";

// `GET /v1/admin/connectors/catalogue` through the real admin listener over the real connector runtime and registry,
// whose tools a loopback MCP server lists. Every name, value and address is synthetic.

const root = randomBytes(32).toString("base64url");
const db: Queryable = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: (work) => work(db) };

interface Directory { state: string; items: { id: string; configured: number; available: number }[] }

async function catalogue(deps: Pick<AdminAppDeps, "connectors">): Promise<{ status: number; text: string; body: Directory }> {
  const tokens = tokenCache(store, db, {});
  await tokens.refresh();
  const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens, store, db, log: () => undefined, ...deps });
  const response = await app.request("/v1/admin/connectors/catalogue", { headers: { authorization: `Bearer ${root}` } });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Directory };
}

const row = (body: Directory, id: string) => body.items.find((one) => one.id === id);

describe("GET /v1/admin/connectors/catalogue", () => {
  it("answers off with no rows on an engine without a connector file", async () => {
    expect(await catalogue({ connectors: () => undefined })).toMatchObject({ status: 200, body: { state: "off", items: [] } });
  });

  it("counts declared kinds only, open tools as available, a stale tool as configured but not available, and an unreadable file as unavailable", async () => {
    const fixture = await connectorFixture("lookup");
    try {
      // The connector is named after one catalogue kind and declares another: only the declaration counts.
      expect(await fixture.command("add", "--name", "jira", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
      expect(await fixture.command("approve", "--name", "jira", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
      expect(await fixture.command("satisfies", "--name", "jira", "--kinds", "zoho-desk")).toMatchObject({ ok: true });
      const runtime = fixture.runtime([]);
      await runtime.relist();

      const usable = await catalogue({ connectors: () => runtime });
      expect(usable.status).toBe(200);
      expect(usable.body.state).toBe("on");
      expect(usable.body.items.map((one) => one.id)).toEqual(connectorCatalogue.map((one) => one.id));
      expect(row(usable.body, "zoho-desk")).toEqual({ id: "zoho-desk", configured: 1, available: 1 });
      expect(row(usable.body, "jira")).toEqual({ id: "jira", configured: 0, available: 0 });
      for (const leak of [fixture.url, "127.0.0.1", "catalog-token", "lookup", "synthetic record", "registrationId"]) expect(usable.text).not.toContain(leak);

      // The server changes the tool's listing: the approval stands but is withheld until the operator approves again.
      fixture.listed.set("lookup", { description: "Reads a record differently" });
      await runtime.relist();
      expect(runtime.withheldReason(connectorToolId("jira", "lookup"))).toBe("tool-needs-reapproval");
      const stale = await catalogue({ connectors: () => runtime });
      expect(row(stale.body, "zoho-desk")).toEqual({ id: "zoho-desk", configured: 1, available: 0 });

      writeFileSync(fixture.registryFile, "{ not json");
      expect(await catalogue({ connectors: () => runtime })).toMatchObject({ status: 200, body: { state: "unavailable", items: [] } });
    } finally {
      await fixture.close();
    }
  });
});

it("previews only new zone refusals across running entries without changing the registry or contacting connectors", async () => {
  const fixture = await connectorFixture("lookup", ["search"]);
  try {
    const command = async (...args: string[]) => { expect(await fixture.command(...args)).toMatchObject({ ok: true }); };
    await command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token");
    await command("add", "--name", "other", "--url", fixture.url, "--secret", "file:catalog-token");
    for (const [name, tool] of [["catalog", "lookup"], ["catalog", "search"], ["other", "search"]] as const) {
      await command("approve", "--name", name, "--tool", tool, "--scope", "Reads one synthetic record for anyone using this agent.");
    }
    const runtime = fixture.runtime([]);
    const lookup = connectorToolId("catalog", "lookup"), search = connectorToolId("catalog", "search");
    const other = connectorToolId("other", "search");
    const entry = (agentId: string, tools: string[], memoryRetentionDays?: number) => ({
      agent: { agentId, userId: `bot-${agentId}`, username: `user-${agentId}`, ownerUserId: "owner-1", status: "active", tokenState: "present",
        roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: agentId === "admin" ? "admin-agent:admin" : `/run/secrets/${agentId}`, profile: { tools }, memoryRetentionDays,
    });
    const entries = parseRegistry({ agents: [
      entry("page", [lookup, "docs_search", "docs_read"], 0),
      entry("admin", [search]), entry("file", [search, "github_search_issues"], 0),
      entry("held", [search, "docs_search"], 0), entry("history", ["docs_read"], 0), entry("unrelated", ["docs_read"]),
      entry("already", [search, "rocketchat_thread_read"], 0), entry("split", [search, other], 0),
    ] }).agents;
    const admissions = hostAdmissions(runtime);
    const page = entries[0]!, history = entries[4]!;
    admissions.set(mintAdmission(page, pageAdmissionKey(4, page), runtime));
    admissions.set({ ...mintAdmission(history, pageAdmissionKey(2, history), runtime), provenanceConnectors: new Set(["catalog"]) });
    let reloads = 0;
    runtime.onRegistry(() => { reloads++; });
    // The current file no longer approves the page tool. Its admission still counts, as does history alone.
    await command("unapprove", "--name", "catalog", "--tool", "lookup");
    await command("zone", "--zone", "shared", "--connectors", "catalog,other", "--public", "--memory");
    const connectors = { runtime, installationId: "test", agents: [], retentionDays: 30, githubMode: "public" as const };
    const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens: tokenCache(store, db), store, db,
      log: () => undefined, zoneSource: () => ({ entries, connectors, offlineHeld: ["docs_search"], admissions }) });
    const preview = (extra = {}) => app.request("/v1/admin/connectors/zone-preview", {
      method: "POST", headers: { authorization: `Bearer ${root}` },
      body: JSON.stringify({ name: "shared", connectors: ["catalog"], groups: [], publicTools: false, memory: false, ...extra }),
    });
    const snapshot = () => [readStampedRegistry(fixture.registryFile).stamp, readdirSync(dirname(fixture.registryFile)).sort(), fixture.frames.length, reloads];
    const before = snapshot();
    const mixed = (agentId: string, tool: string) => ({ agentId, reason: "connector-zone-mixed", memoryBlocked: false, blockedTools: [tool] });
    expect(await (await preview()).json()).toEqual({ checkedAgents: 7, affectedAgents: [
      { agentId: "admin", reason: "connector-memory-off", memoryBlocked: true, blockedTools: [] },
      mixed("file", "github_search_issues"), mixed("history", "docs_read"), mixed("page", "docs_read"), mixed("split", other),
    ] });
    expect(await (await preview({ connectors: ["catalog", "other"], publicTools: true, memory: true })).json()).toEqual({ checkedAgents: 7, affectedAgents: [] });
    for (const [extra, error] of [
      [{ apply: true }, "connector-zone-invalid"], [{ url: fixture.url }, "connector-zone-invalid"],
      [{ connectors: ["unknown"] }, "connector-unknown"], [{ name: "other" }, "connector-zone-taken"],
    ] as const) {
      const response = await preview(extra);
      expect([response.status, await response.json()]).toEqual([400, { error }]);
    }
    expect(snapshot()).toEqual(before);
    writeFileSync(fixture.registryFile, "{");
    const unavailable = await preview();
    expect([unavailable.status, await unavailable.json()]).toEqual([503, { error: "zone-preview-unavailable" }]);
  } finally { await fixture.close(); }
});
