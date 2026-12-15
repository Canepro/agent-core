import { readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectorToolId } from "../connectors/tool-id.ts";
import { CONNECTOR_RECORD_ADVICE, connectorZoneAdvice, MAX_ZONE_ADVICE_CHARS, MAX_ZONE_ADVICE_TOOLS, WITHHELD_TOOL_ADVICE } from "../seats/tool-refusals.ts";
import { createSeatRecordClient, SEAT_CONNECTOR_DEFINITIONS_PATH, SeatTransportError, type SeatTransportRequest, type SeatTransportResponse } from "../seats/transport.ts";
import { connectorFixture } from "../test/connector-fixture.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { mintAdmission, pageAdmissionKey } from "./admitted-entries.ts";
import type { TokenConnectors } from "./connectors.ts";
import { parseRegistry } from "./model.ts";
import { pageReport, type PageReportOptions, refusalAdvice, REPORT_MIN_INTERVAL_MS, reportCeiling, reportPoster, reportSender, reportSkips, type Seen, workspaceFilesDisabledAdvice } from "./page-report.ts";
import { LEGACY_REPORT_BYTES } from "./places.ts";
import { negotiateReportVersion, SEAT_REPORT_CONTRACT_VERSIONS as versions, workspaceFilesNote } from "./page-report-contract.ts";

// The token route's page report with the operator's connectors (page-report.ts): the report's `setup` names each
// approved connector's listing, and every listing the page has not stored goes up through the page's own
// connector-definitions route, once, until the page acknowledges it. The page is a fake behind the real record
// client; the connector is a loopback MCP server. Every id and value is synthetic.

const engineId = "00000000-0000-4000-8000-0000000000e1";
const bindings = parseRegistry({ agents: [{
  agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
  tokenFile: "/run/secrets/alpha",
}] });

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined); });

/** The page's report and connector-definitions routes: each report answered with what the page has stored so far. */
function fakePage() {
  const reports: { setup?: { connectors: { name: string; registrationId: string; listingDigest: string; tools: { name: string; approved: boolean; note?: string }[] }[] } }[] = [];
  const chunks: { connectorName: string; registrationId: string; listingDigest: string; chunkIndex: number; chunkCount: number; tools: { name: string; description?: string }[] }[] = [];
  const stored: { connectorName: string; registrationId: string; listingDigest: string }[] = [];
  let failNext = 0;
  const execute = (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
    const body = JSON.parse(req.body?.toString("utf8") ?? "{}") as Record<string, unknown>;
    const json = (status: number, value: unknown) => Promise.resolve({ status, body: Buffer.from(JSON.stringify(value)) });
    if (new URL(req.url).pathname.endsWith(SEAT_CONNECTOR_DEFINITIONS_PATH)) {
      if (failNext > 0) { failNext -= 1; return json(503, { success: false }); }
      const chunk = body as unknown as (typeof chunks)[number];
      chunks.push(chunk);
      if (chunk.chunkIndex + 1 < chunk.chunkCount) return json(200, { success: true, status: "staged" });
      stored.push({ connectorName: chunk.connectorName, registrationId: chunk.registrationId, listingDigest: chunk.listingDigest });
      return json(200, { success: true, status: "committed" });
    }
    reports.push(body);
    return json(200, { success: true, acceptedReportVersions: ["1.2.0", "1.5.0"], storedDefinitions: stored });
  };
  return { reports, chunks, stored, fail: (count: number) => { failNext = count; }, client: createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute }) };
}

describe("the token route's page report with connectors", () => {
  it("uploads each approved connector's full listing the page lacks, once, and again only after a failure's backoff", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const page = fakePage();
    const logs: Record<string, unknown>[] = [];
    let stopped = false;
    // The uploader reads Date.now when it is made, so the spy goes in first; the clock keeps running, ahead by `skew`.
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    cleanups.push(() => { clock.mockRestore(); return Promise.resolve(); });
    const post = reportPoster({ bindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token", modelRoutes: ["openrouter/synthetic"], connectors }, page.client, (line) => { logs.push(line); }, () => stopped);
    const snapshot = { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] };

    // The first upload fails: logged by a fixed code, and the next report within the backoff sends nothing more.
    page.fail(1);
    await post(new Map(), snapshot, "1.5.0");
    expect(page.chunks).toEqual([]);
    expect(logs).toEqual([{ event: "connector-definitions-upload-failed", connector: "catalog", reason: "definitions-http-503" }]);
    await post(new Map(), snapshot, "1.5.0");
    expect(page.chunks).toEqual([]);

    // Past the first failure's 5-second backoff, the same poster sends the listing whole, under the digest the
    // report's setup names, with the tool's definition.
    skew += 6_000;
    await post(new Map(), snapshot, "1.5.0");
    const advertised = page.reports[2]?.setup?.connectors[0];
    expect(advertised?.name).toBe("catalog");
    expect(advertised?.tools.map((tool) => [tool.name, tool.approved, tool.note])).toEqual([["lookup", true, "Reads one synthetic record; anyone who can talk to the agent can see it."]]);
    expect(page.chunks.map((chunk) => [chunk.connectorName, chunk.registrationId, chunk.listingDigest, chunk.chunkIndex, chunk.chunkCount, chunk.tools.map((tool) => [tool.name, tool.description])]))
      .toEqual([["catalog", advertised?.registrationId, advertised?.listingDigest, 0, 1, [["lookup", "Reads a record"]]]]);
    // Stored now: the next report uploads nothing; at 1.3.0, without setup, nothing either; once stopped, nothing.
    await post(new Map(), snapshot, "1.5.0");
    await post(new Map(), snapshot, "1.3.0");
    expect(page.chunks).toHaveLength(1);
    expect(page.reports.map((report) => report.setup === undefined)).toEqual([false, false, false, false, true]);
    stopped = true;
    page.stored.length = 0;
    await post(new Map(), snapshot, "1.5.0");
    expect(page.chunks).toHaveLength(1);
  });

  it("leaves connector tools and every tool entry's note out of a 1.2.0 report, and keeps both from 1.3.0", async () => {
    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("approve", "--name", "catalog", "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const connectorIds = connectors.runtime.entries().map((entry) => entry.id);
    expect(connectorIds).toHaveLength(1);
    const options = { bindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(["rocketchat_room_read", "rocketchat_room_search"]), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], connectors };
    const report = (contract: "1.2.0" | "1.3.0" | "1.5.0") => pageReport(options, new Map(), { listening: false, agents: [] }, contract);
    const roomTools = ["rocketchat_attachment_read", "rocketchat_room_read", "rocketchat_room_search", "rocketchat_thread_read"];

    // 1.2.0, the report every engine starts with: the page refuses a `note` or a connector tool there, so neither goes.
    const old = report("1.2.0");
    expect(old.catalogue.tools).toEqual(expect.arrayContaining(roomTools));
    expect(old.catalogue.toolEntries.map((entry) => Object.keys(entry).sort())).toEqual(old.catalogue.tools.map(() => ["effect", "id", "name"]));
    for (const id of connectorIds) {
      expect(old.catalogue.tools).not.toContain(id);
      expect(old.catalogue.toolEntries.map((entry) => entry.id)).not.toContain(id);
      expect(old.seats.flatMap((seat) => seat.allowedTools)).not.toContain(id);
    }
    expect(old.setup).toBeUndefined();

    // From 1.3.0 the approved connector tool and every note are back, the room tools' and the connector's.
    for (const contract of ["1.3.0", "1.5.0"] as const) {
      const now = report(contract);
      const notes = new Map(now.catalogue.toolEntries.map((entry) => [entry.id, entry.note]));
      for (const id of connectorIds) {
        expect(now.catalogue.tools).toContain(id);
        expect(now.seats.every((seat) => seat.allowedTools.includes(id))).toBe(true);
        expect(notes.get(id)).toBe("Reads one synthetic record; anyone who can talk to the agent can see it.");
      }
      for (const id of roomTools) expect(notes.get(id)).toEqual(expect.any(String));
    }
  });

  it("advertises declared freeSeats as provisioned for page capacity and ignores a seatId already bound in agents", () => {
    const team = tokenTestTeam(["github_search_code"]);
    const freeOnly = parseRegistry({
      agents: [], roomCeiling: ["chan-1", "chan-2"],
      freeSeats: [{ seatId: "free-one", botUserId: "bot-free-1", credentialGroups: ["github"] }],
    });
    const report = pageReport({ bindings: freeOnly, engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"] }, new Map(), { listening: false, agents: [] }, "1.5.0");
    const expectedTools = ["docs_read", "docs_search", "github_search_code", "rocketchat_attachment_read", "rocketchat_thread_read"];
    expect(report.catalogue.tools).toEqual(expectedTools);
    expect(report.catalogue.toolEntries.map((entry) => entry.id)).toEqual(expectedTools);
    expect(report.setup?.credentialGroups).toEqual([
      { group: "github", status: "open", exclusionsApplied: false },
      { group: "jira", status: "closed", exclusionsApplied: false },
    ]);
    expect(report.seats).toEqual([{
      seatId: "free-one",
      botId: "bot-free-1",
      state: "provisioned",
      availability: "unavailable",
      reason: "seat-provisioned",
      allowedRooms: ["chan-1", "chan-2"],
      allowedTools: expectedTools,
      acceptedVersion: 0,
      poisonFloor: 0,
      identity120Seen: false,
      admittedQuestionSeen: false,
    }]);
    // Exact fork capacity/claimability expectations (isSeatClaimableByObservation / computeEngineCapacity):
    // state matches registered->provisioned, botId and room set agree, reason is non-blocking, tools are sorted unique subset of catalogue.
    const registeredSeat = { seatId: "free-one", botUserId: "bot-free-1", state: "registered" as const, allowedRoomIds: ["chan-2", "chan-1"] };
    const observed = report.seats.find((entry) => entry.seatId === registeredSeat.seatId);
    expect(observed).toBeDefined();
    expect(observed?.botId).toBe(registeredSeat.botUserId);
    expect(observed?.state).toBe("provisioned");
    expect(new Set(observed?.allowedRooms)).toEqual(new Set(registeredSeat.allowedRoomIds));
    expect(["fence-closed", "seat-poisoned", "seat-no-model-route"]).not.toContain(observed?.reason);
    const catalogueSet = new Set(report.catalogue.tools);
    expect(observed?.allowedTools.every((tool, index, list) => catalogueSet.has(tool) && (index === 0 || (list[index - 1] ?? "") < tool))).toBe(true);
    // Malformed freeSeats fail with token-agent-registry-invalid; duplicates within freeSeats fail with token-agent-registry-duplicate.
    expect(() => parseRegistry({ agents: [], freeSeats: [{ seatId: "BAD SEAT", botUserId: "bot-free-1" }] })).toThrow(/^token-agent-registry-invalid:/);
    expect(() => parseRegistry({ agents: [], freeSeats: [{ seatId: "free-one", botUserId: "bot-free-1", extra: true }] })).toThrow(/^token-agent-registry-invalid:/);
    expect(() => parseRegistry({ agents: [], freeSeats: [{ seatId: "free-one", botUserId: "bot-free-1" }, { seatId: "free-one", botUserId: "bot-free-2" }] })).toThrow(/^token-agent-registry-duplicate: seatId$/);
    expect(() => parseRegistry({ agents: [], freeSeats: [{ seatId: "free-one", botUserId: "bot-free-1" }, { seatId: "free-two", botUserId: "bot-free-1" }] })).toThrow(/^token-agent-registry-duplicate: botUserId$/);
    // A declared free seat whose seatId already appears in agents parses without error and is ignored in the report.
    const overlapped = parseRegistry({
      agents: [{ agent: bindings.agents[0]!.agent, tokenFile: bindings.agents[0]!.tokenFile }],
      freeSeats: [{ seatId: "alpha", botUserId: "bot-other", credentialGroups: ["github"] }],
    });
    const overlappedReport = pageReport({ bindings: overlapped, engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"] }, new Map(), { listening: false, agents: [] }, "1.5.0");
    expect(overlappedReport.seats.filter((entry) => entry.seatId === "alpha")).toHaveLength(1);
    expect(overlappedReport.seats[0]).toMatchObject({ seatId: "alpha", botId: "bot-alpha", state: "unprovisioned", reason: "seat-unprovisioned" });
    expect(overlappedReport.catalogue.tools).not.toContain("github_search_code");
    expect(overlappedReport.setup?.credentialGroups).toEqual([
      { group: "github", status: "closed", exclusionsApplied: false },
      { group: "jira", status: "closed", exclusionsApplied: false },
    ]);
  });

  it("sends at most one report per 6-second floor, the last one asked for sent once the floor passes, a longer Retry-After holds past the floor, and an offer changing on every answer stays at ten a minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-12-02T00:00:00.000Z") });
    cleanups.push(() => { vi.useRealTimers(); return Promise.resolve(); });
    const posts: number[] = [];
    let refuse: number | undefined;
    const sender = reportSender({
      post: () => {
        posts.push(Date.now());
        const retry = refuse;
        refuse = undefined;
        // No offered versions: every report goes at 1.2.0, so no changed offer brings a follow-up.
        return retry === undefined ? Promise.resolve({ headHints: [] }) : Promise.reject(new SeatTransportError("http-429", retry));
      },
      hinted: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => { sender.stop(); return Promise.resolve(); });
    const start = Date.now();
    await sender.send();
    // Five more asked for inside the floor: none goes yet, and the floor's end brings exactly one.
    for (let n = 0; n < 5; n += 1) { await vi.advanceTimersByTimeAsync(1_000); await sender.send(); }
    expect(posts.map((at) => at - start)).toEqual([0]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(posts.map((at) => at - start)).toEqual([0, REPORT_MIN_INTERVAL_MS]);
    // A 429 with Retry-After: 20 holds the next report 20 seconds, past the 6-second floor.
    refuse = 20;
    await sender.send();
    const refusedAt = Date.now();
    await sender.send();
    await vi.advanceTimersByTimeAsync(19_999);
    expect(posts.at(-1)).toBe(refusedAt);
    await vi.advanceTimersByTimeAsync(1);
    expect(posts.slice(2).map((at) => at - refusedAt)).toEqual([0, 20_000]);
    // An offer that flips between 1.5.0 and 1.2.0 on every answer, with a report asked for every second: each run's
    // follow-up goes at once, but both posts charge the floor, so the next pair waits 12 seconds and a minute sees ten.
    const bounced: number[] = [];
    let flip = false;
    const bouncing = reportSender({
      post: () => {
        bounced.push(Date.now());
        flip = !flip;
        return Promise.resolve({ headHints: [], acceptedReportVersions: flip ? ["1.5.0"] : ["1.2.0"] });
      },
      hinted: () => undefined,
      log: () => undefined,
    });
    cleanups.push(() => { bouncing.stop(); return Promise.resolve(); });
    const from = Date.now();
    for (let n = 0; n < 60; n += 1) { await bouncing.send(); await vi.advanceTimersByTimeAsync(1_000); }
    const minute = bounced.map((at) => at - from).filter((at) => at < 60_000);
    expect(minute).toEqual([0, 0, 12_000, 12_000, 24_000, 24_000, 36_000, 36_000, 48_000, 48_000]);
    expect(minute.length).toBeLessThanOrEqual(10);
  });

  /** Two bound agents, alpha listing the connector's tools and beta none, both read live and listening; the connector set up. */
  async function withdrawalSetup() {
    const fixture = await connectorFixture("lookup", ["search"]);
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    for (const tool of ["lookup", "search"]) expect(await fixture.command("approve", "--name", "catalog", "--tool", tool, "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const lookup = connectorToolId("catalog", "lookup"), search = connectorToolId("catalog", "search");
    const agent = (agentId: string, tools: string[]) => ({
      agent: { agentId, userId: `bot-${agentId}`, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: `/run/secrets/${agentId}`, profile: { tools },
    });
    const two = parseRegistry({ agents: [agent("alpha", [lookup, search]), agent("beta", ["docs_search"])] });
    const [alpha, beta] = two.agents as [typeof two.agents[0], typeof two.agents[0]];
    // As the page source holds them: each read live at version 1, admitted against the operator's file then.
    const seen = new Map<string, Seen>([alpha, beta].map((entry) => [entry.agent.agentId, { kind: "live", entry, version: 1, admitted: mintAdmission(entry, pageAdmissionKey(1, entry), connectors.runtime) }]));
    const snapshot = { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }, { agentId: "beta", listening: true, tokenState: "present" }] };
    const options = { bindings: two, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], connectors };
    return { fixture, connectors, lookup, search, seen, snapshot, options };
  }

  it("keeps a running seat available with its withheld connector tools at 1.6.0: a changed tool stays selectable, an unapproved or removed one only as a retained choice", async () => {
    const { fixture, lookup, search, seen, snapshot, options } = await withdrawalSetup();
    const seat = (report: ReturnType<typeof pageReport>, seatId: string) => report.seats.find((one) => one.seatId === seatId) as Record<string, unknown> | undefined;
    const healthy = pageReport(options, seen, snapshot, "1.6.0");
    expect(seat(healthy, "alpha")).toMatchObject({ availability: "available", reason: "ready", toolHealth: "ok", withheld: [] });
    expect(seat(healthy, "alpha")).not.toHaveProperty("advice");
    // The server adds a display label to `lookup`: the timer's listing drops it.
    fixture.listed.set("lookup", { _meta: { "io.example/label": "synthetic display label" } });
    await options.connectors.runtime.relist();
    const changed = pageReport(options, seen, snapshot, "1.6.0");
    expect(seat(changed, "alpha")).toMatchObject({ availability: "available", reason: "ready", toolHealth: "degraded", withheld: [{ tool: lookup, reason: "tool-needs-reapproval" }], advice: WITHHELD_TOOL_ADVICE["tool-needs-reapproval"] });
    expect(seat(changed, "alpha")).not.toHaveProperty("retainedSelections");
    // Still approved in the operator's file: selectable, marked, on every seat, so an unrelated save keeps it.
    expect(changed.catalogue.toolEntries.find((entry) => entry.id === lookup)).toMatchObject({ id: lookup, state: "needs-reapproval" });
    expect(changed.catalogue.tools).toContain(lookup);
    expect([seat(changed, "alpha")?.["allowedTools"], seat(changed, "beta")?.["allowedTools"]]).toEqual([expect.arrayContaining([lookup, search]), expect.arrayContaining([lookup, search])]);
    expect(JSON.stringify(changed)).not.toContain("synthetic display label");
    // Below 1.6.0 the seat reads as before: available, ready, and only the tools open now.
    const older = pageReport(options, seen, snapshot, "1.5.0");
    expect(seat(older, "alpha")).toMatchObject({ availability: "available", reason: "ready" });
    expect(seat(older, "alpha")).not.toHaveProperty("toolHealth");
    expect(older.catalogue.tools).not.toContain(lookup);
    // The operator unapproves `search`: the running seat keeps it only as a retained choice, which no seat may select.
    expect(await fixture.command("unapprove", "--name", "catalog", "--tool", "search")).toMatchObject({ ok: true });
    const unapproved = pageReport(options, seen, snapshot, "1.6.0");
    expect(seat(unapproved, "alpha")).toMatchObject({
      toolHealth: "degraded", withheld: [{ tool: lookup, reason: "tool-needs-reapproval" }, { tool: search, reason: "tool-unapproved" }],
      advice: `${WITHHELD_TOOL_ADVICE["tool-needs-reapproval"]} ${WITHHELD_TOOL_ADVICE["tool-unapproved"]}`,
      retainedSelections: [{ tool: search, state: "unapproved", selectable: false }],
    });
    expect(unapproved.catalogue.tools).not.toContain(search);
    expect(unapproved.seats.flatMap((one) => one.allowedTools)).not.toContain(search);
    // The connector is removed: both tools are retained choices only, and nothing offers them.
    expect(await fixture.command("remove", "--name", "catalog")).toMatchObject({ ok: true });
    const removed = pageReport(options, seen, snapshot, "1.6.0");
    expect(seat(removed, "alpha")).toMatchObject({
      withheld: [{ tool: lookup, reason: "tool-unapproved" }, { tool: search, reason: "tool-unapproved" }],
      retainedSelections: [{ tool: lookup, state: "unapproved", selectable: false }, { tool: search, state: "unapproved", selectable: false }],
    });
    expect(removed.seats.flatMap((one) => one.allowedTools)).not.toContain(lookup);
    expect(seat(removed, "beta")).toMatchObject({ toolHealth: "ok", withheld: [] });
  });

  it("keeps a page seat that ticks a public tool on an offline engine available, the tool withheld as not available offline and never offered", () => {
    // The offline profile (startup.ts): docs_search and docs_read leave the host's ceiling and are held back.
    const host = tokenTestTeam();
    const team = { ...host, tools: host.tools.filter((tool) => !tool.startsWith("docs_")), toolsOff: [...host.toolsOff, "docs_search" as const, "docs_read" as const], offlineHeld: ["docs_search", "docs_read"] as const };
    const registry = parseRegistry({ agents: [{
      agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: "/run/secrets/alpha", profile: { tools: ["rocketchat_thread_read", "docs_search"] },
    }] });
    const [alpha] = registry.agents as [typeof registry.agents[0]];
    const seen = new Map<string, Seen>([["alpha", { kind: "live", entry: alpha, version: 1 }]]);
    const report = pageReport({ bindings: registry, engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openai/local-model"] }, seen, { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }, "1.6.0");
    expect(report.seats.find((one) => one.seatId === "alpha")).toMatchObject({
      availability: "available", reason: "ready", toolHealth: "degraded", withheld: [{ tool: "docs_search", reason: "not-available-offline" }],
      advice: WITHHELD_TOOL_ADVICE["not-available-offline"], retainedSelections: [{ tool: "docs_search", state: "unavailable", selectable: false }],
    });
    expect([report.catalogue.tools.includes("docs_search"), report.catalogue.tools.includes("rocketchat_thread_read")]).toEqual([false, true]);
  });

  it("keeps a page seat saved on an older skills version available at 1.6.0, degraded with advice naming the skill it runs without", () => {
    const team = { ...tokenTestTeam(), skills: { repository: "synthetic/skills", commit: "b".repeat(40), skills: ["kept-skill"] } };
    const registry = parseRegistry({ agents: [{
      agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: "/run/secrets/alpha", profile: { tools: ["docs_search"], skills: { commit: "a".repeat(40), ids: ["kept-skill", "removed-skill"] } },
    }] });
    const [alpha] = registry.agents as [typeof registry.agents[0]];
    const seen = new Map<string, Seen>([["alpha", { kind: "live", entry: alpha, version: 1 }]]);
    const report = pageReport({ bindings: registry, engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"] }, seen, { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }, "1.6.0");
    expect(report.seats.find((one) => one.seatId === "alpha")).toMatchObject({
      availability: "available", reason: "ready", toolHealth: "degraded", withheld: [],
      advice: "This agent runs without the skill removed-skill, which this deployment's skills no longer include. Save the agent again to clear this notice.",
    });
  });

  it("keeps a page seat that lists an acting tool available while connector actions are off, the tool withheld and retained as unavailable", async () => {
    const fixture = await connectorFixture("lookup", ["update"]);
    cleanups.push(() => fixture.close());
    fixture.listed.set("update", { annotations: { readOnlyHint: false } });
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    expect(await fixture.command("class", "--name", "catalog", "--tool", "lookup", "--as", "free-read", "--by", "operator-one")).toMatchObject({ ok: true });
    expect(await fixture.command("class", "--name", "catalog", "--tool", "update", "--as", "routine", "--by", "operator-one")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "zone-one", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const lookup = connectorToolId("catalog", "lookup"), update = connectorToolId("catalog", "update");
    const registry = parseRegistry({ agents: [{
      agent: { agentId: "alpha", userId: "bot-alpha", username: "alpha-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: "/run/secrets/alpha", profile: { tools: [lookup, update] },
    }] });
    const [alpha] = registry.agents as [typeof registry.agents[0]];
    // Admitted from the page with both tools: the acting tool's connector is in its provenance, so zone checks keep it.
    const admitted = mintAdmission(alpha, pageAdmissionKey(1, alpha), connectors.runtime);
    expect([[...admitted.admittedConnectorTools], [...admitted.provenanceConnectors]]).toEqual([[[lookup, "catalog"], [update, "catalog"]], ["catalog"]]);
    const seen = new Map<string, Seen>([["alpha", { kind: "live", entry: alpha, version: 1, admitted }]]);
    const options = { bindings: registry, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], connectors };
    const report = pageReport(options, seen, { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }] }, "1.6.0");
    expect(report.seats.find((one) => one.seatId === "alpha")).toMatchObject({
      availability: "available", reason: "ready", toolHealth: "degraded", withheld: [{ tool: update, reason: "connector-actions-disabled" }],
      advice: WITHHELD_TOOL_ADVICE["connector-actions-disabled"], retainedSelections: [{ tool: update, state: "unavailable", selectable: false }],
    });
    // Nothing offers it: not in the catalogue, not selectable on any seat; the free read stays.
    expect([report.catalogue.tools.includes(lookup), report.catalogue.tools.includes(update)]).toEqual([true, false]);
    expect(report.seats.flatMap((one) => one.allowedTools)).not.toContain(update);
  });

  it("says a connector file it cannot read is unavailable at 1.6.0 and uploads nothing, falls back to 1.3.0 below it, and recovers both, with the model routes wherever there is a setup", async () => {
    const { fixture, lookup, search, seen, snapshot, options: plain } = await withdrawalSetup();
    // The model route's Engine Setup row does not come from the connector file: it stays while that file cannot be read.
    const route = { id: "openrouter/synthetic", provider: "openrouter", class: "priced" as const, capLabel: "$5/day" };
    const options = { ...plain, modelRouteSetup: () => [route] };
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    cleanups.push(() => { clock.mockRestore(); return Promise.resolve(); });
    const registryText = readFileSync(fixture.registryFile, "utf8");
    for (const offer of [["1.2.0", "1.3.0", "1.4.0", "1.5.0", "1.6.0"], ["1.2.0", "1.3.0", "1.4.0", "1.5.0"]]) {
      writeFileSync(fixture.registryFile, registryText);
      const reports: Record<string, unknown>[] = [];
      let chunks = 0;
      const client = createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute: (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
        const body = JSON.parse(req.body?.toString("utf8") ?? "{}") as Record<string, unknown>;
        if (new URL(req.url).pathname.endsWith(SEAT_CONNECTOR_DEFINITIONS_PATH)) { chunks += 1; return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ success: true, status: "committed" })) }); }
        reports.push(body);
        return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: offer, storedDefinitions: [] })) });
      } });
      const poster = reportPoster(options, client, () => undefined, () => false);
      const sender = reportSender({ ceiling: reportCeiling, skip: () => reportSkips(options), post: (contract) => poster(seen, snapshot, contract), hinted: () => undefined, log: () => undefined });
      cleanups.push(() => { sender.stop(); return Promise.resolve(); });
      const send = async () => { skew += 2 * REPORT_MIN_INTERVAL_MS + 1; await sender.send(); return reports.at(-1) as { contractVersion: string; setup?: Record<string, unknown>; seats: Record<string, unknown>[] }; };
      const top = offer.at(-1);
      // Readable: the newest version both name, with the whole setup, and the listing goes up.
      const readable = await send();
      expect([readable.contractVersion, readable.setup?.["connectors"] !== undefined, readable.setup?.["modelRoutes"], chunks]).toEqual([top, true, [route], 1]);
      if (top === "1.6.0") expect(readable.setup).toMatchObject({ availability: "available" });
      // Unreadable: 1.6.0 says so with the fixed reason and keeps the seat available, degraded; 1.5.0 cannot, so 1.3.0.
      writeFileSync(fixture.registryFile, "{");
      const unreadable = await send();
      if (top === "1.6.0") {
        expect(unreadable.contractVersion).toBe("1.6.0");
        expect(unreadable.setup).toEqual({ availability: "unavailable", reason: "connector-registry-invalid", credentialGroups: expect.any(Array) as unknown, modelRoutes: [route] });
        expect(unreadable.seats.find((one) => one["seatId"] === "alpha")).toMatchObject({
          availability: "available", toolHealth: "degraded",
          withheld: [{ tool: lookup, reason: "connector-registry-unreadable" }, { tool: search, reason: "connector-registry-unreadable" }],
          retainedSelections: [{ tool: lookup, state: "unavailable", selectable: false }, { tool: search, state: "unavailable", selectable: false }],
        });
      } else {
        expect([unreadable.contractVersion, unreadable.setup]).toEqual(["1.3.0", undefined]);
      }
      expect(chunks).toBe(1);
      // Readable again: back to the newest version, with the setup and a healthy seat.
      writeFileSync(fixture.registryFile, registryText);
      const restored = await send();
      expect([restored.contractVersion, restored.setup?.["connectors"] !== undefined, restored.setup?.["modelRoutes"]]).toEqual([top, true, [route]]);
      if (top === "1.6.0") expect(restored.seats.find((one) => one["seatId"] === "alpha")).toMatchObject({ toolHealth: "ok", withheld: [] });
    }
  });

  it("negotiates 1.7.0 through the report sender when the workspace offers it, and omits connectorActions on an older offer", async () => {
    const through = (top: (typeof versions)[number]) => versions.slice(0, versions.indexOf(top) + 1);
    const base = { bindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"] };
    const post = async (options: PageReportOptions, offer: readonly string[]) => {
      const reports: { contractVersion?: string; setup?: Record<string, unknown> }[] = [];
      const client = createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute: (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
        reports.push(JSON.parse(req.body?.toString("utf8") ?? "{}") as { contractVersion?: string; setup?: Record<string, unknown> });
        // No storedDefinitions: the definitions upload does not run, so this list is only reports.
        return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: offer })) });
      } });
      const poster = reportPoster(options, client, () => undefined, () => false);
      const sender = reportSender({ ceiling: reportCeiling, skip: () => reportSkips(options), post: (contract) => poster(new Map(), { listening: false, agents: [] }, contract), hinted: () => undefined, log: () => undefined });
      cleanups.push(() => { sender.stop(); return Promise.resolve(); });
      await sender.send();
      return reports;
    };
    const last = (reports: { contractVersion?: string; setup?: Record<string, unknown> }[]) => reports.at(-1);
    // No connectors file: the host flag is the only source. A workspace that offers 1.7.0 is sent 1.7.0, after the first 1.2.0.
    const noFile = { connectors: undefined };
    expect(reportSkips(noFile)).toEqual([]);
    for (const connectorActions of [true, false]) {
      const reports = await post({ ...base, connectorActions }, through("1.7.0"));
      expect(reports.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.7.0"]);
      expect(last(reports)?.setup).toMatchObject({ availability: "available", connectorActions, connectors: [] });
    }
    // A workspace that stops at 1.6.0 keeps that contract and never receives the field, even with the host flag on.
    const older = await post({ ...base, connectorActions: true }, through("1.6.0"));
    expect(older.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.6.0"]);
    expect(last(older)?.setup).not.toHaveProperty("connectorActions");

    const fixture = await connectorFixture();
    cleanups.push(() => fixture.close());
    expect(await fixture.command("add", "--name", "catalog", "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
    const agents: string[] = [];
    // The runtime is built with actions on. The posted flag still follows the host option alone.
    const connectors: TokenConnectors = { runtime: fixture.runtime(agents, () => undefined, true), installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    expect(reportSkips({ connectors })).toEqual([]);
    for (const connectorActions of [true, false]) {
      const reports = await post({ ...base, connectors, connectorActions }, through("1.7.0"));
      expect(reports.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.7.0"]);
      expect(last(reports)?.setup).toMatchObject({ availability: "available", connectorActions });
    }
    // An unreadable file skips only 1.4.0 and 1.5.0. 1.7.0 still goes, with the flag and no connector list.
    writeFileSync(fixture.registryFile, "{");
    expect(reportSkips({ connectors })).toEqual(["1.4.0", "1.5.0"]);
    for (const connectorActions of [true, false]) {
      const reports = await post({ ...base, connectors, connectorActions }, through("1.7.0"));
      expect(reports.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.7.0"]);
      const setup = last(reports)?.setup;
      expect(setup).toMatchObject({ availability: "unavailable", reason: "connector-registry-invalid", connectorActions });
      expect(setup).not.toHaveProperty("connectors");
    }
    // An offer that stops at 1.5.0 cannot use 1.4.0 or 1.5.0 while the file is unreadable, so the sender posts 1.3.0 with no setup.
    const fallen = await post({ ...base, connectors, connectorActions: true }, through("1.5.0"));
    expect(fallen.map((one) => one.contractVersion)).toEqual(["1.2.0", "1.3.0"]);
    expect(last(fallen)?.setup).toBeUndefined();
  });

  it("negotiates the new-agent offer separately from the host ceiling and a bound agent's edit list", () => {
    const none = { listening: false, agents: [] };
    const seen = new Map<string, Seen>();
    const team: PageReportOptions["team"] = { ...tokenTestTeam(), tools: ["jira_search", "github_search_issues"] };
    const agents = [{ ...bindings.agents[0]!, credentialGroups: ["github"] as const }];
    const options = { bindings: { ...bindings, agents }, engineId, workspaceId: "workspace-1", team, githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], connectorActions: true };
    const previous = pageReport(options, seen, none, "1.7.0");
    expect(previous).not.toHaveProperty("capacity");
    expect(previous.setup).toMatchObject({ connectorActions: true });
    const offered = ["1.9.0", "1.9.1"];
    const old = pageReport(options, seen, none, negotiateReportVersion(offered, "1.9.0"));
    expect(old.capacity).toMatchObject({ dynamicPlaces: false, maxPlaces: 50, defaultAllowedTools: [...team.tools].sort() });
    expect(old.capacity).not.toHaveProperty("newAgentAllowedTools");
    const contract = negotiateReportVersion(offered, reportCeiling());
    expect(contract).toBe("1.9.1");
    expect(pageReport(options, seen, none, contract).capacity?.newAgentAllowedTools).toEqual([]);
    const current = pageReport({ ...options, bindings: { ...options.bindings, pageCredentialGroups: ["jira"] } }, seen, none, contract);
    expect(current.capacity).toMatchObject({ defaultAllowedTools: [...team.tools].sort(), newAgentAllowedTools: ["jira_search"] });
    expect(current.seats[0]?.allowedTools).toEqual(["github_search_issues"]);
    expect(current).not.toHaveProperty("seatsTruncated");
  });

  it("reports one room limit and bounded setup warnings without legacy room lists on 1.10.0", () => {
    const options: PageReportOptions = {
      bindings: { ...bindings, freeSeats: [{ seatId: "free-one", botUserId: "bot-free-1", credentialGroups: [] }] },
      engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token", modelRoutes: ["openrouter/synthetic"],
      warnings: () => [
        { code: "room-limit-advised", agentId: "alpha", groups: ["github", "custom"] },
        { code: "room-limit-advised", agentId: "free-one", groups: ["github", "jira"] },
        { code: "room-limit-advised", agentId: "connector-only", groups: ["custom"] },
      ],
    };
    const none = { listening: false, agents: [] };
    const contract = negotiateReportVersion(["1.9.1", "1.10.0"], reportCeiling());
    const report = pageReport(options, new Map(), none, contract);
    expect(report.capacity).toMatchObject({ roomCeiling: { mode: "none", rooms: [], locked: false }, newAgentAllowedTools: expect.any(Array) as unknown });
    expect(report.capacity).not.toHaveProperty("claimedRooms");
    expect(report.catalogue.skillEntries).toBeDefined();
    expect(report.seats).toHaveLength(2);
    for (const seat of report.seats) expect(seat).not.toHaveProperty("allowedRooms");
    expect(report.setup?.warnings).toEqual([{ code: "room-limit-advised", agents: 2, groups: ["github", "jira"] }]);
    const sharedOnly = pageReport({ ...options, warnings: () => [
      { code: "room-limit-advised", agentId: "alpha", groups: ["custom"] },
    ] }, new Map(), none, contract);
    expect(sharedOnly.setup?.warnings).toEqual([]);
    const limited = pageReport({ ...options, warnings: () => [], hostRooms: () => ({ rooms: ["room-1"], locked: false }) }, new Map(), none, contract);
    expect(limited.capacity).toMatchObject({ roomCeiling: { mode: "rooms", rooms: ["room-1"], locked: false } });
    expect(pageReport(options, new Map(), none, "1.9.1").setup).not.toHaveProperty("warnings");
  });

  it("fits capacity and refused claims inside the 1.8.0 byte budget and leaves them off older reports", () => {
    const none = { listening: false, agents: [] };
    const seen = new Map<string, Seen>([["alpha", { kind: "live", entry: bindings.agents[0]!, version: 2 }]]);
    const refused = Array.from({ length: 8 }, (_, index) => ({ seatId: `refused-${String(index)}`, claimId: `claim-${String(index)}`, reason: "capacity-full" as const }));
    const base = {
      bindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"],
      refusedClaims: () => refused,
      capacity: () => ({
        activePlaces: 1, maxPlaces: 50, dynamicPlaces: true, activeModelRoutes: 1, maxModelRoutes: 32,
        reportBytesLimit: 64 * 1024, reportSeatsLimit: 10,
      }),
    };
    const loose = pageReport({ ...base, reportCaps: () => ({ maxBytes: 1024 * 1024, maxSeats: 50, rotation: 0 }) }, seen, none, "1.8.0");
    const natural = Buffer.byteLength(JSON.stringify(loose), "utf8");
    expect(loose.capacity?.reportBytesUsed).toBe(natural);
    expect(loose.capacity?.reportSeatsUsed).toBe(loose.seats.length);
    expect(loose.refusedClaims).toHaveLength(8);
    expect(natural).toBeLessThanOrEqual(1024 * 1024);
    const tight = pageReport({ ...base, reportCaps: () => ({ maxBytes: natural, maxSeats: 0, rotation: 0 }) }, seen, none, "1.8.0");
    const tightBytes = Buffer.byteLength(JSON.stringify(tight), "utf8");
    expect(tight.seats).toEqual([]);
    expect(tightBytes).toBeLessThanOrEqual(natural);
    expect(tight.capacity?.reportBytesUsed).toBe(tightBytes);
    expect(tight.capacity?.reportSeatsUsed).toBe(0);
    expect(tight.seatsTruncated).toBe(true);
    const older = pageReport({ ...base, reportCaps: () => ({ maxBytes: 1024 * 1024, maxSeats: 50, rotation: 0 }) }, seen, none, "1.7.0");
    expect(older).not.toHaveProperty("capacity");
    expect(older).not.toHaveProperty("refusedClaims");
    expect(older).not.toHaveProperty("seatsTruncated");
    expect(Buffer.byteLength(JSON.stringify(older), "utf8")).toBeLessThanOrEqual(LEGACY_REPORT_BYTES);
  });

  it("clamps a 1.7.0 report to 256 KiB even when the saved peer allows 1 MiB", () => {
    const rooms = Array.from({ length: 20 }, (_, index) => `room-${"r".repeat(40)}-${String(index)}`);
    const freeSeats = Array.from({ length: 220 }, (_, index) => ({
      seatId: `free-${String(index)}`, botUserId: `bot-free-${String(index)}`, credentialGroups: [],
    }));
    const wide = parseRegistry({ ...bindings, freeSeats, roomCeiling: ["chan-1", ...rooms] });
    const caps = () => ({ maxBytes: 1024 * 1024, maxSeats: 500, rotation: 0 });
    const options = { bindings: wide, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], reportCaps: caps };
    const current = pageReport(options, new Map(), { listening: false, agents: [] }, "1.8.0");
    const previous = pageReport(options, new Map(), { listening: false, agents: [] }, "1.7.0");
    const currentBytes = Buffer.byteLength(JSON.stringify(current), "utf8");
    const previousBytes = Buffer.byteLength(JSON.stringify(previous), "utf8");
    expect(currentBytes).toBeGreaterThan(LEGACY_REPORT_BYTES);
    expect(currentBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(current.capacity?.reportBytesUsed).toBe(currentBytes);
    expect(previousBytes).toBeLessThanOrEqual(LEGACY_REPORT_BYTES);
  });

  it("logs a degraded report and advances the rotation the next report uses", () => {
    const logs: { tier: number; bytes: number; rows: number }[] = [];
    let rotation = 0;
    const seen = new Map<string, Seen>([["alpha", { kind: "live", entry: bindings.agents[0]!, version: 1 }]]);
    const options = {
      bindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"],
      reportCaps: () => ({ maxBytes: 400, maxSeats: 1, rotation }),
      onDegraded: (detail: { tier: number; bytes: number; rows: number }) => { logs.push(detail); rotation += 1; },
    };
    const first = pageReport(options, seen, { listening: false, agents: [] }, "1.8.0");
    const second = pageReport(options, seen, { listening: false, agents: [] }, "1.8.0");
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]?.tier).toBeGreaterThan(0);
    expect(first.seatsTruncated === true || second.seatsTruncated === true || logs[0]?.tier !== undefined).toBe(true);
    expect(rotation).toBe(logs.length);
    expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBe(first.capacity?.reportBytesUsed);
    expect(Buffer.byteLength(JSON.stringify(second), "utf8")).toBe(second.capacity?.reportBytesUsed);
  });
});

describe("the Files switch on the Agents page", () => {
  const base = { bindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(), githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"] };
  const none = { listening: false, agents: [] };

  it("offers Files nowhere while the host keeps no agent files, and says why a seat that lists it is refused from 1.3.0", () => {
    const refused = new Map<string, Seen>([["alpha", { kind: "refused", reason: "workspace-files-disabled", version: 2 }]]);
    for (const filesEnabled of [undefined, false]) {
      const report = pageReport({ ...base, filesEnabled }, refused, none, "1.6.0");
      expect([report.catalogue.tools, report.catalogue.toolEntries.map((entry) => entry.id), report.seats[0]?.allowedTools].flat()).not.toContain("workspace_files");
      expect(report.seats[0]).toMatchObject({ availability: "unavailable", reason: "workspace-files-disabled", advice: workspaceFilesDisabledAdvice });
    }
    expect(pageReport(base, refused, none, "1.2.0").seats[0]).not.toHaveProperty("advice");
  });

  it("offers Files to every seat as a change, with its one-sentence note from 1.3.0 and none below, while the host keeps agent files", () => {
    const at = (contract: "1.2.0" | "1.3.0" | "1.6.0") => pageReport({ ...base, filesEnabled: true }, new Map(), none, contract);
    for (const contract of ["1.3.0", "1.6.0"] as const) {
      const report = at(contract);
      expect(report.catalogue.tools).toContain("workspace_files");
      expect(report.seats[0]?.allowedTools).toContain("workspace_files");
      expect(report.catalogue.toolEntries.find((entry) => entry.id === "workspace_files")).toEqual({ id: "workspace_files", name: "Files", effect: "change", note: workspaceFilesNote });
    }
    expect(workspaceFilesNote.length).toBeGreaterThanOrEqual(20);
    expect(workspaceFilesNote.length).toBeLessThanOrEqual(500);
    expect(at("1.2.0").catalogue.toolEntries.find((entry) => entry.id === "workspace_files")).toEqual({ id: "workspace_files", name: "Files", effect: "change" });
  });
});

describe("data-zone refusal advice on the Agents page", () => {
  it("names the declared zone and conflicting tool ids on refused seats and rejected saves, respects githubMode and offlineHeld, and omits advice below 1.3.0", async () => {
    const longNames = Array.from({ length: 6 }, (_, i) => `read_${i}_${"x".repeat(37)}`);
    const fixture = await connectorFixture("lookup", longNames);
    cleanups.push(() => fixture.close());
    for (const name of ["catalog", "other"]) {
      expect(await fixture.command("add", "--name", name, "--url", fixture.url, "--secret", "file:catalog-token")).toMatchObject({ ok: true });
      expect(await fixture.command("approve", "--name", name, "--tool", "lookup", "--scope", "Reads one synthetic record; anyone who can talk to the agent can see it.")).toMatchObject({ ok: true });
    }
    expect(await fixture.command("zone", "--zone", "catalog-strict", "--connectors", "catalog")).toMatchObject({ ok: true });
    const agents: string[] = [];
    const runtime = fixture.runtime(agents);
    const catalogLookup = connectorToolId("catalog", "lookup");
    const otherLookup = connectorToolId("other", "lookup");
    const connectors: TokenConnectors = { runtime, installationId: "token-test", agents, retentionDays: 30, githubMode: "token" };
    const makeEntry = (agentId: string, tools: string[], memoryRetentionDays = 0) => parseRegistry({
      agents: [{
        agent: {
          agentId, userId: `bot-${agentId}`, username: `${agentId}-bot`, ownerUserId: "owner-1",
          status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] },
          askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" },
        },
        tokenFile: `/run/secrets/${agentId}`,
        profile: { tools },
        memoryRetentionDays,
      }],
    }).agents[0]!;

    const mixedEntry = makeEntry("alpha", [catalogLookup, otherLookup, "docs_search", "workspace_files", "workspace_commands"], 0);
    const memoryAndToolsEntry = makeEntry("alpha", [catalogLookup, "docs_search"], 7);
    const memoryOnlyEntry = makeEntry("alpha", [catalogLookup], 7);
    const healthyEntry = makeEntry("beta", [otherLookup, "docs_search"], 7);
    const twoBindings = parseRegistry({
      agents: [
        { agent: mixedEntry.agent, tokenFile: mixedEntry.tokenFile },
        { agent: healthyEntry.agent, tokenFile: healthyEntry.tokenFile },
      ],
    });
    const base: PageReportOptions = {
      bindings: twoBindings, engineId, workspaceId: "workspace-1", team: tokenTestTeam(),
      githubMode: "token", modelRoutes: ["openrouter/synthetic"], connectors,
    };
    const snapshot = { listening: true, agents: [{ agentId: "alpha", listening: true, tokenState: "present" }, { agentId: "beta", listening: true, tokenState: "present" }] };

    // Refused seat: names the zone and conflicting tools (including another connector's tool and workspace_files), not allowed switches.
    const refusedSeen = new Map<string, Seen>([
      ["alpha", { kind: "refused", reason: "connector-zone-mixed", version: 2, entry: mixedEntry }],
      ["beta", { kind: "live", entry: healthyEntry, version: 1 }],
    ]);
    const refusedReport = pageReport(base, refusedSeen, snapshot, "1.6.0");
    const alphaRefused = refusedReport.seats.find((seat) => seat.seatId === "alpha");
    const betaHealthy = refusedReport.seats.find((seat) => seat.seatId === "beta");
    expect(alphaRefused?.advice).toBe(
      `This agent combines connector tools with tools outside data zone catalog-strict: ${otherLookup}, docs_search, workspace_files. Remove those tools, or ask the operator to put them in one zone, then publish again.`,
    );
    expect(alphaRefused?.advice).not.toContain("workspace_commands");
    expect(alphaRefused?.advice).not.toContain(fixture.url);
    expect(betaHealthy).not.toHaveProperty("advice");
    expect(pageReport(base, refusedSeen, snapshot, "1.2.0").seats.find((seat) => seat.seatId === "alpha")).not.toHaveProperty("advice");

    // offlineHeld tools are excluded from zone advice just as spec.ts excludes them from zoneRefusal.
    const offlineTeam = { ...tokenTestTeam(), offlineHeld: ["docs_search"] as const };
    const offlineAdvice = refusalAdvice("connector-zone-mixed", mixedEntry, { ...base, team: offlineTeam });
    expect(offlineAdvice).toContain("workspace_files");
    expect(offlineAdvice).not.toContain("docs_search");

    // The page refuses advice for a healthy seat even if its latest edit was rejected.
    const rejectedSeen = new Map<string, Seen>([
      ["alpha", { kind: "live", entry: makeEntry("alpha", ["docs_search"]), version: 1, rejectedSave: { version: 2, reason: "connector-memory-off", entry: memoryAndToolsEntry } }],
    ]);
    const running = pageReport(base, rejectedSeen, snapshot, "1.10.0").seats[0];
    expect(running).toMatchObject({ availability: "available", reason: "ready", toolHealth: "ok", acceptedVersion: 1 });
    expect(running).not.toHaveProperty("advice");
    const degraded = pageReport({ ...base, team: offlineTeam }, rejectedSeen, snapshot, "1.6.0").seats[0];
    expect(degraded).toMatchObject({ availability: "available", toolHealth: "degraded", acceptedVersion: 1 });
    expect(degraded?.advice).toMatch(/Not available offline.*catalog-strict.*previous saved version/);
    const stopped = { listening: false, agents: [] };
    const rejectedAdvice = pageReport(base, rejectedSeen, stopped, "1.6.0").seats[0]?.advice;
    expect(rejectedAdvice).toBe(
      "This agent uses a connector in data zone catalog-strict, which does not allow conversation memory or the tool docs_search. Set memory to off and remove it, or ask the operator to widen that zone, then publish again. The agent keeps running on its previous saved version.",
    );

    // The old page counts the previous-version notice in its 500-character limit.
    for (const name of longNames) {
      expect(await fixture.command("approve", "--name", "other", "--tool", name, "--scope", "Reads one synthetic record for anyone who asks.")).toMatchObject({ ok: true });
    }
    const longEntry = makeEntry("alpha", [catalogLookup, ...longNames.map(name => connectorToolId("other", name))], 7);
    rejectedSeen.set("alpha", { kind: "live", entry: makeEntry("alpha", [catalogLookup]), version: 1,
      rejectedSave: { version: 2, reason: "connector-memory-off", entry: longEntry } });
    for (const contract of ["1.3.0", "1.5.0"] as const) {
      const advice = pageReport(base, rejectedSeen, stopped, contract).seats[0]?.advice;
      expect(advice).toMatch(/catalog-strict.*connection_other_read_0_.*and [0-9]+ more.*previous saved version\.$/);
      expect(advice?.length).toBeLessThanOrEqual(500);
    }

    // Memory-only conflict names the zone and memory without listing tools.
    expect(refusalAdvice("connector-memory-off", memoryOnlyEntry, base)).toBe(
      "This agent uses a connector in data zone catalog-strict, which does not allow conversation memory. Set memory to off for this agent, or ask the operator to allow memory in that zone, then publish again.",
    );

    // githubMode parity: under --public --memory, github_search_issues is blocked in token mode and allowed in public mode.
    expect(await fixture.command("zone", "--zone", "catalog-strict", "--connectors", "catalog", "--public", "--memory")).toMatchObject({ ok: true });
    const githubEntry = makeEntry("alpha", [catalogLookup, "github_search_issues"], 7);
    expect(refusalAdvice("connector-zone-mixed", githubEntry, base)).toContain("github_search_issues");
    expect(refusalAdvice("connector-zone-mixed", githubEntry, { ...base, connectors: { ...connectors, githubMode: "public" } }))
      .toBe("This agent combines connector tools with tools outside data zone catalog-strict. Remove the tools from other systems, or ask the operator to put them in one zone, then publish again.");

    // Admitted provenance fallback: if a connector tool is later unapproved, refused seat advice still resolves its zone via admitted state.
    expect(await fixture.command("zone", "--zone", "catalog-strict", "--connectors", "catalog")).toMatchObject({ ok: true });
    const both = makeEntry("alpha", [catalogLookup, otherLookup], 7);
    const prior = mintAdmission(both, pageAdmissionKey(1, both), runtime);
    const admitted = mintAdmission(mixedEntry, pageAdmissionKey(2, mixedEntry), runtime);
    expect(await fixture.command("unapprove", "--name", "catalog", "--tool", "lookup")).toMatchObject({ ok: true });
    const admittedRefused = new Map<string, Seen>([["alpha", { kind: "refused", reason: "connector-zone-mixed", version: 2, entry: mixedEntry, admitted }]]);
    const admittedAdvice = pageReport(base, admittedRefused, snapshot, "1.6.0").seats.find((seat) => seat.seatId === "alpha")?.advice;
    expect(admittedAdvice).toContain("data zone catalog-strict");
    expect(admittedAdvice).toContain("docs_search");

    // The current owner comes before the withdrawn one even when the latter is listed first.
    expect(await fixture.command("zone", "--zone", "catalog-strict", "--connectors", "catalog", "--memory")).toMatchObject({ ok: true });
    expect(await fixture.command("zone", "--zone", "other-strict", "--connectors", "other")).toMatchObject({ ok: true });
    expect(runtime.zoneRefusal([catalogLookup, otherLookup], 7, prior.provenanceConnectors)).toBe("connector-memory-off");
    const current = refusalAdvice("connector-memory-off", both, base, prior);
    expect(current).toContain("data zone other-strict");
    expect(current).toContain(catalogLookup);
    expect(current).not.toContain("catalog-strict");

    // Fallback when entry or connector registry is unavailable.
    expect(refusalAdvice("connector-zone-mixed", undefined, base)).toBe(CONNECTOR_RECORD_ADVICE["connector-zone-mixed"]);
    expect(refusalAdvice("connector-memory-off", memoryOnlyEntry, { ...base, connectors: undefined })).toBe(CONNECTOR_RECORD_ADVICE["connector-memory-off"]);
    writeFileSync(fixture.registryFile, "{");
    expect(refusalAdvice("connector-zone-mixed", mixedEntry, base)).toBe(CONNECTOR_RECORD_ADVICE["connector-zone-mixed"]);
  });

  it("bounds data-zone refusal advice to MAX_ZONE_ADVICE_TOOLS and MAX_ZONE_ADVICE_CHARS and drops unsafe identifiers", () => {
    const longTools = Array.from({ length: 8 }, (_, index) => `connection_longconnectorname_tool_${String(index).padStart(2, "0")}_${"a".repeat(24)}`);
    const noisyTools = [...longTools, "bad tool!", "https://secret.invalid/key", "docs_search", "docs_search"];
    for (const reason of ["connector-zone-mixed", "connector-memory-off"] as const) {
      const advice = connectorZoneAdvice(reason, { zone: "z".repeat(32), blockedTools: noisyTools });
      expect(advice.length).toBeLessThanOrEqual(MAX_ZONE_ADVICE_CHARS);
      expect(advice).toMatch(/, and \d+ more\./);
      expect(advice).not.toContain("bad tool!");
      expect(advice).not.toContain("https://secret.invalid/key");
      const listed = longTools.filter((id) => advice.includes(id));
      expect(listed.length).toBeGreaterThanOrEqual(1);
      expect(listed.length).toBeLessThanOrEqual(MAX_ZONE_ADVICE_TOOLS);
    }
    // An invalid zone name is never echoed.
    const safeFallback = connectorZoneAdvice("connector-zone-mixed", { zone: "BAD ZONE https://evil.invalid", blockedTools: ["docs_search"] });
    expect(safeFallback).toBe("This agent combines connector tools with a tool outside its data zone: docs_search. Remove it, or ask the operator to put them in one zone, then publish again.");
  });
});
