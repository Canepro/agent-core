import { png } from "../sandbox-runner/test/viewport.ts";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { dataZone } from "../connections/profile.ts";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { buildSpec, conversationHash } from "../sandbox-runner/docker-spec.ts";
import type { RunnerDoctor } from "../sandbox-runner/protocol.ts";
import { readyDoctor } from "../test/internet-offer.ts";
import { browserRenderer } from "../sandbox-runner/browser.ts";
import { BoxDriver } from "../sandbox-runner/driver.ts";
import { FakeDocker, testConfig, testImage } from "../sandbox-runner/test/fake-docker.ts";
import { decodeRecord110 } from "../seats/record.ts";
import { createSeatRecordClient, SEAT_HEAD_PATH, SEAT_REPORT_PATH, type SeatTransportRequest, type SeatTransportResponse } from "../seats/transport.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import type { PlaceStore } from "./place-store.ts";
import { type HostEntry, parseRegistry, type Registry } from "./model.ts";
import { agentOffer, commandsAdvice, pageReport, type Seen } from "./page-report.ts";
import { commandSwitchNotes, toolEntry } from "./page-report-contract.ts";
import { pageRegistrySource } from "./page-source.ts";
import { agentSpec, specRefusal } from "./spec.ts";

// Commands for Agents page agents (ADR 0082): the page's two ticks set a page agent's computer, under the operator's
// pageComputer ceiling and only with a sandbox runner; above it the seat is refused with fixed advice, and every entry
// the host gets, a held retirement's included, has commands no higher than the ceiling now. Every id is synthetic.

const engineId = "engine-synthetic-1";
const team = tokenTestTeam();
const commandIds = ["workspace_commands", "workspace_commands_unasked"];

const binding = (name: string, approvalPolicy?: Record<string, unknown>) => ({
  agent: {
    agentId: name, userId: `bot-${name}-1`, username: `${name}-bot`, ownerUserId: "owner-1", status: "draft", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" },
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
  },
  tokenFile: `/run/secrets/${name}-bot`,
});

const recordBytes = (seatId: string, version: number, tools: readonly string[], extra: Record<string, unknown> = {}) => JSON.stringify({
  contractVersion: "1.1.0", id: seatId, version, updatedAt: "2026-12-01T00:00:00.000Z", name: `Agent ${seatId}`, instructions: `You are ${seatId}; answer briefly.`,
  model: { provider: "openrouter", id: `synthetic/${seatId}-model` }, tools: ["docs_search", ...tools], skills: { commit: "c".repeat(40), ids: [] }, memory: { retentionDays: 30 },
  limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd: 1 }, status: "published", chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-listed"] }, ...extra,
});

/** The page's head route over `heads` (seat id to version, ticks and extra record fields), changeable between reads. */
function page(heads: Map<string, { version: number; tools: readonly string[]; extra?: Record<string, unknown> }>) {
  const execute = (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
    const target = new URL(req.url);
    if (target.pathname.endsWith(SEAT_REPORT_PATH)) return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify({ success: true, acceptedReportVersions: ["1.10.0"] })) });
    const seatId = target.searchParams.get("seat") ?? "";
    const head = heads.get(seatId);
    if (!target.pathname.endsWith(SEAT_HEAD_PATH) || head === undefined) return Promise.resolve({ status: 404, body: Buffer.alloc(0) });
    const bytes = recordBytes(seatId, head.version, head.tools, head.extra);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const envelope = { contractVersion: "1.1.0", requestId: req.headers["x-request-id"] ?? "", engineId, seatId, seatState: "claimed", kind: "head", headVersion: head.version, version: head.version, digest, bytes };
    return Promise.resolve({ status: 200, body: Buffer.from(JSON.stringify(envelope)) });
  };
  return createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute });
}

/** A page source over `agents`, with the bindings file read from `onDisk` on each reload, and each registry it gives the host. */
async function source(agents: ReturnType<typeof binding>[], heads: Parameters<typeof page>[0], options: { pageComputer?: string; pageBrowser?: string; commandsEnabled?: boolean; browserAvailable?: () => boolean; places?: PlaceStore; claims?: HostEntry[]; freeSeats?: Registry["freeSeats"] } = {}) {
  const ceilings = (pageComputer: string | undefined, pageBrowser: string | undefined) => ({ ...(pageComputer === undefined ? {} : { pageComputer }), ...(pageBrowser === undefined ? {} : { pageBrowser }) });
  const { claims, freeSeats } = options;
  const rooms = ["chan-listed"];
  let onDisk: unknown = { version: 1, agents, freeSeats, ...ceilings(options.pageComputer, options.pageBrowser) };
  const logs: Record<string, unknown>[] = [];
  const log = (line: Record<string, unknown>): void => { logs.push(line); };
  const pageSource = pageRegistrySource({
    envRooms: rooms,
    claims: claims && {
      bindings: () => Promise.resolve({ entries: claims, renewed: new Set<string>() }),
      listing: () => new Set(claims.map(entry => entry.agent.agentId)), pending: () => false,
      release: () => Promise.resolve(true), restore: () => Promise.resolve(), setRooms: () => undefined,
    },
    bindings: parseRegistry(onDisk), client: page(heads), engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"],
    refusal: () => undefined, log, reads: createPageReadBudget({ readsPerMinute: 100_000, log }), commandsEnabled: options.commandsEnabled ?? true,
    ...(options.browserAvailable === undefined ? {} : { browserAvailable: options.browserAvailable }),
    readBindings: () => onDisk, ...(options.places === undefined ? {} : { places: options.places }),
  });
  const registries: Registry[] = [await pageSource.initial()];
  // The agents each change held paused: a retirement whose tombstone has not landed.
  const pauses: string[][] = [];
  const stop = new AbortController();
  void pageSource.watch((next, change) => {
    if (next !== undefined) registries.push(next);
    pauses.push([...change.pause ?? []]);
    return Promise.resolve({ outcome: "applied", version: next?.version ?? 1, started: 0, stopped: 0, updated: 0 });
  }, stop.signal);
  const of = (agentId: string): HostEntry | undefined => registries.at(-1)?.agents.find((entry) => entry.agent.agentId === agentId);
  const computer = (agentId: string) => of(agentId)?.agent.approvalPolicy.computer;
  const browser = (agentId: string) => of(agentId)?.agent.approvalPolicy.browser;
  const refused = (agentId: string) => logs.filter((line) => line["event"] === "page-source-entry-refused" && line["agentId"] === agentId).map((line) => line["reason"]);
  /** Writes a new bindings file with `pageComputer` and reloads it, as SIGHUP does. */
  const ceiling = async (version: number, pageComputer: string | undefined, pageBrowser?: string, seats = freeSeats) => {
    onDisk = { version, agents, freeSeats: seats, ...ceilings(pageComputer, pageBrowser) };
    return pageSource.request();
  };
  return { pageSource, registries, pauses, of, computer, browser, refused, ceiling, stop };
}

describe("an Agents page agent's commands (ADR 0082)", () => {
  it("uses the operator's website choice only for the reserved id and bot, without granting tools", async () => {
    const names = ["listed", "other", "wrong", "dynamic", "unticked"];
    const claims = parseRegistry({ agents: names.map(name => binding(name)) }).agents;
    const heads = new Map(names.map(name => [name, { version: 1, tools: name === "unticked" ? [] : ["workspace_commands"] }]));
    const seat = (seatId: string) => ({ seatId, botUserId: "bot-" + seatId + "-1", credentialGroups: [] });
    const freeSeats = [
      { ...seat("listed"), internet: "allow-list" as const, allowList: ["Docs.Example.org"] },
      seat("other"), { ...seat("wrong"), botUserId: "different-bot", internet: "full" as const },
      { ...seat("unticked"), internet: "full" as const },
    ];
    const s = await source([], heads, { claims, freeSeats, pageComputer: "ask" });
    try {
      const policy = (id: string) => s.of(id)?.agent.approvalPolicy;
      expect(policy("listed")).toMatchObject({ internet: "allow-list", allowList: ["docs.example.org"], computer: "ask" });
      for (const id of ["other", "wrong", "dynamic"]) {
        expect(policy(id)?.computer).toBe("ask");
        expect(policy(id)?.internet ?? "none").toBe("none");
        expect(policy(id)?.allowList).toBeUndefined();
      }
      expect(policy("unticked")).toMatchObject({ internet: "full", computer: "off", browser: "off" });
      const changed = freeSeats.map(item => item.seatId === "listed" ? seat("listed") : item);
      expect(await s.ceiling(2, "ask", undefined, changed)).toMatchObject({ outcome: "refused", reason: "identity-changed" });
      expect(policy("listed")?.internet).toBe("allow-list");
    } finally { s.stop.abort(); }
    for (const fields of [{ internet: "allow-list", allowList: [] }, { allowList: ["docs.example.org"] }, { internet: "full", fullInternetCommandApproval: "conversation" }]) {
      expect(() => parseRegistry({ agents: [], freeSeats: [{ ...seat("listed"), ...fields }] })).toThrow(/registry-invalid/);
    }
  });

  it("runs each agent at what its ticks ask under an allow ceiling, keeping the binding's approvers and command rooms", async () => {
    const named = { mode: "named_approvers", approverUserIds: ["owner-1"], computerRoomIds: ["chan-listed"] };
    const heads = new Map([
      ["none", { version: 1, tools: [] }], ["ask", { version: 1, tools: ["workspace_commands"] }],
      ["alone", { version: 1, tools: ["workspace_commands_unasked"] }], ["both", { version: 1, tools: commandIds }],
    ]);
    const s = await source([binding("none"), binding("ask", named), binding("alone"), binding("both")], heads, { pageComputer: "allow" });
    expect(["none", "ask", "alone", "both"].map(s.computer)).toEqual(["off", "ask", "allow", "allow"]);
    // The binding's browser (its default here) stays; no tick sets it.
    expect(s.of("ask")?.agent.approvalPolicy).toEqual({ ...named, roomSaves: "ask", computer: "ask", browser: "off" });
    s.stop.abort();
  });

  it("never runs a binding's own computer for a page agent: the ticks decide, and no ticks is off", async () => {
    const heads = new Map([["filed", { version: 1, tools: [] }]]);
    const s = await source([binding("filed", { mode: "asker", approverUserIds: [], computer: "allow" })], heads, { pageComputer: "allow" });
    expect(s.computer("filed")).toBe("off");
    s.stop.abort();
  });

  it("refuses ticks above the ceiling with the fixed reason, and runs that agent's fallback with commands off", async () => {
    const heads = new Map([["ask", { version: 1, tools: ["workspace_commands"] }], ["alone", { version: 1, tools: ["workspace_commands_unasked"] }], ["plain", { version: 1, tools: [] }]]);
    const askOnly = await source([binding("ask"), binding("alone"), binding("plain")], heads, { pageComputer: "ask" });
    expect([askOnly.computer("ask"), askOnly.of("ask")?.agent.status]).toEqual(["ask", "active"]);
    expect([askOnly.refused("alone"), askOnly.computer("alone"), askOnly.of("alone")?.agent.status]).toEqual([["workspace-commands-over-ceiling"], "off", "refused"]);
    askOnly.stop.abort();
    // Off by default, and off without a runner whatever the ceiling says: every tick is refused, plain agents run.
    for (const options of [{}, { pageComputer: "allow", commandsEnabled: false }]) {
      const off = await source([binding("ask"), binding("alone"), binding("plain")], heads, options);
      expect([off.refused("ask"), off.refused("alone"), off.refused("plain")]).toEqual([["workspace-commands-disabled"], ["workspace-commands-disabled"], []]);
      expect(["ask", "alone", "plain"].map(off.computer)).toEqual(["off", "off", "off"]);
      expect(off.of("plain")?.agent.status).toBe("active");
      off.stop.abort();
    }
  });

  it("reads the ceiling again on a bindings reload: lowered, ticked agents are turned off with commands off; raised, they run again", async () => {
    const heads = new Map([["ask", { version: 1, tools: ["workspace_commands"] }], ["both", { version: 1, tools: commandIds }], ["plain", { version: 1, tools: [] }]]);
    const s = await source([binding("ask"), binding("both"), binding("plain")], heads, { pageComputer: "allow" });
    expect(["ask", "both"].map(s.computer)).toEqual(["ask", "allow"]);
    expect(await s.ceiling(2, "ask")).toMatchObject({ outcome: "applied" });
    expect([s.computer("ask"), s.computer("both"), s.of("both")?.agent.status, s.refused("both")]).toEqual(["ask", "off", "refused", ["workspace-commands-over-ceiling"]]);
    expect(await s.ceiling(3, "off")).toMatchObject({ outcome: "applied" });
    expect(["ask", "both", "plain"].map(s.computer)).toEqual(["off", "off", "off"]);
    expect([s.of("ask")?.agent.status, s.of("plain")?.agent.status]).toEqual(["refused", "active"]);
    expect(await s.ceiling(4, "allow")).toMatchObject({ outcome: "applied" });
    expect(["ask", "both"].map(s.computer)).toEqual(["ask", "allow"]);
    s.stop.abort();
  });

  it("runs a published agent moved to draft or disabled with commands off, its ticks kept, and at its ticks again once republished", async () => {
    const heads = new Map<string, { version: number; tools: readonly string[]; extra?: Record<string, unknown> }>([["ask", { version: 1, tools: ["workspace_commands"] }], ["both", { version: 1, tools: commandIds }]]);
    const s = await source([binding("ask"), binding("both")], heads, { pageComputer: "allow" });
    expect(["ask", "both"].map(s.computer)).toEqual(["ask", "allow"]);
    heads.set("ask", { version: 2, tools: ["workspace_commands"], extra: { status: "draft" } });
    heads.set("both", { version: 2, tools: commandIds, extra: { status: "disabled" } });
    await s.pageSource.request();
    expect(["ask", "both"].map((id) => [s.of(id)?.agent.status, s.computer(id), s.of(id)?.profile?.tools])).toEqual([
      ["draft", "off", ["docs_search", "workspace_commands"]], ["disabled", "off", ["docs_search", ...commandIds]],
    ]);
    heads.set("ask", { version: 3, tools: ["workspace_commands"] });
    heads.set("both", { version: 3, tools: commandIds });
    await s.pageSource.request();
    expect(["ask", "both"].map((id) => [s.of(id)?.agent.status, s.computer(id)])).toEqual([["active", "ask"], ["active", "allow"]]);
    s.stop.abort();
  });

  it("holds a retirement whose tombstone cannot be written, yet gives the host its commands capped at the ceiling now, and a sibling's edit applies", async () => {
    const store: PlaceStore = {
      init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
      isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(false), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
      unacked: () => Promise.resolve([]), readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
    };
    const heads = new Map<string, { version: number; tools: readonly string[]; extra?: Record<string, unknown> }>([["held", { version: 1, tools: commandIds }], ["sibling", { version: 1, tools: [] }]]);
    const s = await source([binding("held"), binding("sibling")], heads, { pageComputer: "allow", places: store });
    expect(s.computer("held")).toBe("allow");
    // The page removes it; the tombstone write fails, so the agent is held with its live entry.
    heads.set("held", { version: 2, tools: commandIds, extra: { status: "removing", removal: { operationId: "00000000-0000-4000-8000-0000000000d1", expectedHeadVersion: 1, requestedAt: "2026-12-01T00:00:00.000Z" } } });
    await s.pageSource.request();
    expect([s.pauses.at(-1), s.computer("held")]).toEqual([["held"], "allow"]);
    // allow to ask: still held, commands at ask; the sibling's new version is in the same registry.
    heads.set("sibling", { version: 2, tools: ["workspace_commands"] });
    expect(await s.ceiling(2, "ask")).toMatchObject({ outcome: "applied" });
    expect([s.pauses.at(-1), s.computer("held"), s.computer("sibling")]).toEqual([["held"], "ask", "ask"]);
    // ask to off: still held, profile kept, commands off; the sibling stops for its tick, as any agent does.
    expect(await s.ceiling(3, "off")).toMatchObject({ outcome: "applied" });
    expect([s.pauses.at(-1), s.computer("held"), s.of("held")?.profile?.tools]).toEqual([["held"], "off", ["docs_search", ...commandIds]]);
    expect(s.computer("sibling")).toBe("off");
    s.stop.abort();
  });
});

describe("the page report's command switches (ADR 0082)", () => {
  const bound = (pageComputer?: string) => parseRegistry({ version: 1, agents: [{ ...binding("alpha"), agent: { ...binding("alpha").agent, status: "active" } }], ...(pageComputer === undefined ? {} : { pageComputer }) });
  const base = { engineId, workspaceId: "workspace-1", team, githubMode: "token" as const, modelRoutes: ["openrouter/synthetic"], filesEnabled: true };
  const none = { listening: false, agents: [] };
  const offered = (report: ReturnType<typeof pageReport>) => [report.catalogue.tools, report.seats[0]?.allowedTools ?? []].map((list) => list.filter((id) => commandIds.includes(id)));

  it("offers Commands from an ask ceiling and Commands without asking only at allow, never without a runner, each a change with its note", () => {
    const at = (pageComputer: string | undefined, commandsEnabled: boolean) => pageReport({ ...base, bindings: bound(pageComputer), commandsEnabled }, new Map(), none, "1.6.0");
    expect([undefined, "off", "ask", "allow"].map((ceiling) => offered(at(ceiling, true)))).toEqual([
      [[], []], [[], []], [["workspace_commands"], ["workspace_commands"]], [commandIds, commandIds],
    ]);
    expect(offered(at("allow", false))).toEqual([[], []]);
    const entries = at("allow", true).catalogue.toolEntries.filter((entry) => commandIds.includes(entry.id));
    expect(entries).toEqual(commandIds.map((id) => ({ id, name: commandSwitchNotes.get(id)?.name, effect: "change", note: commandSwitchNotes.get(id)?.note })));
    expect(pageReport({ ...base, bindings: bound("allow"), commandsEnabled: true }, new Map(), none, "1.2.0").catalogue.toolEntries.filter((entry) => commandIds.includes(entry.id)).map((entry) => Object.keys(entry))).toEqual([["id", "name", "effect"], ["id", "name", "effect"]]);
  });

  it("adapts switch notes to effective host internet mode, keeps preview-only offline, and preserves pre-1.3.0 note omission", () => {
    expect(toolEntry("workspace_commands", true, undefined, "none").note).toBe(commandSwitchNotes.get("workspace_commands")?.note);
    expect(toolEntry("workspace_commands", false, undefined, "full")).not.toHaveProperty("note");
    const allowCmd = toolEntry("workspace_commands", true, undefined, "allow-list").note ?? "";
    const fullCmd = toolEntry("workspace_commands", true, undefined, "full").note ?? "";
    const fullUnasked = toolEntry("workspace_commands_unasked", true, undefined, "full").note ?? "";
    expect(allowCmd).toContain("operator-approved sites");
    expect(allowCmd).toContain("without saved files");
    expect(fullCmd).toContain("public websites");
    expect(fullCmd).not.toContain("every command");
    expect(fullUnasked).toContain("online commands still require approval cards");
    // Preview-only stays strictly offline even if host internet is full; interactive browser separates offline screenshots from online sites.
    const previewUnderFull = toolEntry("workspace_browser", true, "sessions-unsupported", "full").note ?? "";
    expect(previewUnderFull).toContain("with no internet");
    expect(previewUnderFull).toContain("sessions-unsupported");
    expect(previewUnderFull).not.toContain("public websites");
    expect(previewUnderFull).toContain("Requires Files.");
    expect(previewUnderFull).not.toContain("no connectors");
    const offlineBrowser = toolEntry("workspace_browser", true, undefined, "none").note ?? "";
    expect(offlineBrowser).toContain("Agents with a connector can use interactive sessions only when enabled for the agent (clicks, typing and selections ask every time). With a connector, no screenshot is posted once an answer has read data from a connected account.");
    expect(offlineBrowser).not.toContain("Requires Files and no connectors");
    const onlineBrowser = toolEntry("workspace_browser", true, undefined, "full").note ?? "";
    expect(onlineBrowser).toContain("offline screenshots");
    expect(onlineBrowser).toContain("public websites");
    expect(onlineBrowser).toContain("online browser isolation");
    expect(onlineBrowser).toContain("Each new public site needs approval in the conversation");
    expect(onlineBrowser).toContain("Agents with a connector can use interactive sessions only when enabled for the agent (clicks, typing and selections ask every time). With a connector, no screenshot is posted once an answer has read data from a connected account.");
    expect(onlineBrowser).not.toContain("Requires Files and no connectors");

    const runner = (doc: RunnerDoctor | undefined) => ({ reachable: () => true, ready: () => true, sessions: () => true, doctor: () => doc });
    const allowSites = { mode: "allow-list" as const, hosts: ["docs.example.com"], revision: "1".repeat(64) };
    const fullWithSites = { mode: "full" as const, hosts: ["docs.example.com"], revision: "2".repeat(64) };
    const fullOpen = { mode: "full" as const, revision: "3".repeat(64) };
    const offerBase = {
      bindings: parseRegistry({ version: 1, agents: [{ ...binding("alpha"), agent: { ...binding("alpha").agent, status: "active" } }], pageComputer: "allow", pageBrowser: "allow" }),
      team, githubMode: "token" as const, filesEnabled: true, commandsEnabled: true,
    };
    const offlineTeam = { ...team, offlineHeld: ["docs_search"] as const };

    // Offline hosts and missing runner reports never leak configured hosts and keep other switches untouched.
    const missing = agentOffer({ ...offerBase, internet: allowSites });
    expect(missing.internet).toStrictEqual({ mode: "none" });
    expect(missing.tools).toEqual(expect.arrayContaining([...commandIds, "workspace_browser"]));
    expect(agentOffer({ ...offerBase, team: offlineTeam, internet: allowSites, browserRunner: runner(readyDoctor) }).internet).toStrictEqual({ mode: "none" });
    expect(agentOffer({ ...offerBase, internet: allowSites, browserRunner: runner(readyDoctor) }).internet).toStrictEqual(
      { mode: "allow-list", hosts: ["docs.example.com"] },
    );

    expect(agentOffer({ ...offerBase, internet: allowSites, browserRunner: runner(undefined) }).internet).toStrictEqual({ mode: "none" });
    expect(agentOffer({ ...offerBase, internet: allowSites, browserRunner: runner({ ...readyDoctor, egress: false }) }).internet).toStrictEqual({ mode: "none" });
    expect(agentOffer({ ...offerBase, internet: allowSites, browserRunner: runner({ ...readyDoctor, internetCeiling: "none" }) }).internet).toStrictEqual({ mode: "none" });
    const runnerLowered = agentOffer({ ...offerBase, internet: fullWithSites, browserRunner: runner({ ...readyDoctor, internetCeiling: "allow-list" }) });
    expect(runnerLowered.internet).toStrictEqual({ mode: "allow-list", hosts: ["docs.example.com"] });
    expect(runnerLowered.tools).toEqual(expect.arrayContaining([...commandIds, "workspace_browser"]));
    expect(agentOffer({ ...offerBase, internet: fullOpen, browserRunner: runner(readyDoctor) }).internet).toStrictEqual({ mode: "full" });
    expect(agentOffer({ ...offerBase, internet: fullWithSites, browserRunner: runner(readyDoctor) }).internet).toStrictEqual({ mode: "full", hosts: ["docs.example.com"] });

    // The Agents page rejects the entire report for a single out-of-range note.
    for (const internet of [undefined, allowSites, fullOpen]) {
      const { catalogue } = pageReport({ ...base, ...offerBase, internet, browserAvailable: () => true,
        browserRunner: runner(readyDoctor) }, new Map(), none, "1.6.0");
      const browser = catalogue.toolEntries.find(entry => entry.id === "workspace_browser");
      expect(browser?.note).toContain(internet === fullOpen ? "public websites" : internet ? "operator-approved websites" : "no internet");
      for (const { id, note } of catalogue.toolEntries) {
        if (note === undefined) continue;
        expect(note.length, id).toBeGreaterThanOrEqual(20);
        expect(note.length, id).toBeLessThanOrEqual(500);
      }
    }
  });

  it("says why a refused seat cannot start, as a seat reason with advice and never as a withheld tool", () => {
    for (const reason of ["workspace-commands-disabled", "workspace-commands-over-ceiling"]) {
      const refused = new Map<string, Seen>([["alpha", { kind: "refused", reason, version: 2 }]]);
      const report = pageReport({ ...base, bindings: bound("ask"), commandsEnabled: true }, refused, none, "1.6.0");
      expect(report.seats[0]).toMatchObject({ availability: "unavailable", reason, advice: commandsAdvice.get(reason) });
      expect(JSON.stringify((report.seats[0] as Record<string, unknown> | undefined)?.["withheld"] ?? [])).not.toContain(reason);
      expect(pageReport({ ...base, bindings: bound("ask"), commandsEnabled: true }, refused, none, "1.2.0").seats[0]).not.toHaveProperty("advice");
    }
  });
});

describe("an Agents page agent's offline browser (ADR 0082)", () => {
  const ticked = ["workspace_files", "workspace_browser"];
  const store = (unacked: string[] = []): PlaceStore => ({
    init: () => Promise.resolve(), boundIds: () => Promise.resolve(new Set()), remember: () => Promise.resolve(true),
    isRetired: () => Promise.resolve(false), retire: () => Promise.resolve(false), markReleased: () => Promise.resolve(true), markAcked: () => Promise.resolve(true),
    unacked: () => Promise.resolve(unacked.map((agentId) => ({ agentId, botUserId: `bot-${agentId}-1`, operationId: undefined, releasedAt: undefined, releaseAckedAt: undefined }))),
    readPeer: () => Promise.resolve(undefined), writePeer: () => Promise.resolve(true),
  });
  const bound = (pageBrowser?: string) => parseRegistry({ version: 1, agents: [{ ...binding("alpha"), agent: { ...binding("alpha").agent, status: "active" } }], ...(pageBrowser === undefined ? {} : { pageBrowser }) });
  const report = (pageBrowser: string | undefined, commandsEnabled: boolean, available: boolean | undefined, refused?: Seen) => pageReport({
    engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"], filesEnabled: true, bindings: bound(pageBrowser), commandsEnabled,
    ...(available === undefined ? {} : { browserAvailable: () => available }),
  }, new Map(refused === undefined ? [] : [["alpha", refused]]), { listening: false, agents: [] }, "1.6.0");
  const offered = (built: ReturnType<typeof report>) => [built.catalogue.tools, built.seats[0]?.allowedTools ?? []].map((list) => list.includes("workspace_browser"));

  it("session-report: the Browser note distinguishes preview from offline form actions", () => {
    const note = (sessions: boolean) => pageReport({
      engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"], filesEnabled: true, bindings: bound("allow"),
      commandsEnabled: true, browserAvailable: () => true, browserRunner: { ready: () => true, sessions: () => sessions },
    }, new Map(), { listening: false, agents: [] }, "1.6.0").catalogue.toolEntries.find(entry => entry.id === "workspace_browser")?.note;
    expect(note(true)).toMatch(/fill.*no internet/);
    expect(note(false)).toContain("sessions-unsupported");
  });

  it("offers Browser only at pageBrowser allow with a runner whose browser is on, and runs the tick at allow and no tick off, never the binding's own", async () => {
    expect([offered(report(undefined, true, true)), offered(report("allow", true, true)), offered(report("allow", false, undefined)), offered(report("allow", true, false))])
      .toEqual([[false, false], [true, true], [false, false], [false, false]]);
    expect(report("allow", true, true).catalogue.toolEntries.find((entry) => entry.id === "workspace_browser")).toMatchObject({ name: "Browser", effect: "change" });
    const heads = new Map([["ticked", { version: 1, tools: ticked }], ["plain", { version: 1, tools: ["workspace_files"] }]]);
    const s = await source([binding("ticked"), binding("plain", { mode: "asker", approverUserIds: [], browser: "allow" })], heads, { pageBrowser: "allow", browserAvailable: () => true });
    expect([s.browser("ticked"), s.browser("plain"), s.of("ticked")?.agent.status, s.refused("ticked")]).toEqual(["allow", "off", "active", []]);
    s.stop.abort();
  });

  it("refuses a ticked agent with the fixed reason and advice while pageBrowser is off or no runner is set, and runs its fallback off", async () => {
    const heads = new Map([["ticked", { version: 1, tools: ticked }], ["plain", { version: 1, tools: [] }]]);
    for (const options of [{ browserAvailable: () => true }, { pageBrowser: "allow", commandsEnabled: false }]) {
      const s = await source([binding("ticked"), binding("plain")], heads, options);
      expect([s.refused("ticked"), s.browser("ticked"), s.of("ticked")?.agent.status, s.refused("plain"), s.of("plain")?.agent.status]).toEqual([["workspace-browser-disabled"], "off", "refused", [], "active"]);
      s.stop.abort();
    }
    const advice = report("allow", true, true, { kind: "refused", reason: "workspace-browser-disabled", version: 2 }).seats[0];
    expect(advice).toMatchObject({ availability: "unavailable", reason: "workspace-browser-disabled" });
    expect((advice as { advice?: string } | undefined)?.advice).toContain("untick Browser");
  });

  it("has the browser off for a draft, disabled, refused or retiring agent, its ticks kept", async () => {
    const heads = new Map<string, { version: number; tools: readonly string[]; extra?: Record<string, unknown> }>([
      ["drafted", { version: 1, tools: ticked, extra: { status: "draft" } }], ["disabled", { version: 1, tools: ticked, extra: { status: "disabled" } }],
      ["refused", { version: 1, tools: [...ticked, "workspace_commands_unasked"] }],
    ]);
    const allow = { mode: "asker", approverUserIds: [], browser: "allow" };
    const s = await source([binding("drafted"), binding("disabled"), binding("refused"), binding("leaving", allow)], heads, { pageComputer: "ask", pageBrowser: "allow", browserAvailable: () => true, places: store(["leaving"]) });
    expect(["drafted", "disabled", "refused"].map((id) => [s.of(id)?.agent.status, s.browser(id)])).toEqual([["draft", "off"], ["disabled", "off"], ["refused", "off"]]);
    expect([s.of("drafted")?.profile?.tools, s.refused("refused")]).toEqual([["docs_search", ...ticked], ["workspace-commands-over-ceiling"]]);
    expect(s.registries[0]?.retiring?.map((entry) => [entry.agent.agentId, entry.agent.approvalPolicy.browser])).toEqual([["leaving", "off"]]);
    s.stop.abort();
  });

  it("applies a lowered browser ceiling but keeps chat and the tick on a runtime browser loss", async () => {
    let available = true;
    const heads = new Map<string, { version: number; tools: readonly string[]; extra?: Record<string, unknown> }>([["ticked", { version: 1, tools: ticked }], ["held", { version: 1, tools: ticked }]]);
    const s = await source([binding("ticked"), binding("held")], heads, { pageBrowser: "allow", browserAvailable: () => available, places: store() });
    heads.set("held", { version: 2, tools: ticked, extra: { status: "removing", removal: { operationId: "00000000-0000-4000-8000-0000000000d2", expectedHeadVersion: 1, requestedAt: "2026-12-01T00:00:00.000Z" } } });
    await s.pageSource.request();
    expect([s.pauses.at(-1), s.browser("held"), s.browser("ticked")]).toEqual([["held"], "allow", "allow"]);
    expect(await s.ceiling(2, undefined, "off")).toMatchObject({ outcome: "applied" });
    expect([s.refused("ticked"), s.of("ticked")?.agent.status, s.browser("ticked"), s.pauses.at(-1), s.browser("held")]).toEqual([["workspace-browser-disabled"], "refused", "off", ["held"], "off"]);
    expect(await s.ceiling(3, undefined, "allow")).toMatchObject({ outcome: "applied" });
    expect([s.of("ticked")?.agent.status, s.browser("ticked")]).toEqual(["active", "allow"]);
    available = false;
    await s.pageSource.reevaluate();
    expect([s.of("ticked")?.agent.status, s.browser("ticked"), s.browser("held")]).toEqual(["active", "allow", "allow"]);
    available = true;
    await s.pageSource.reevaluate();
    expect([s.of("ticked")?.agent.status, s.browser("ticked")]).toEqual(["active", "allow"]);
    s.stop.abort();
  });
});

describe("the command switches outside the page source (ADR 0082)", () => {
  const config = loadConfig({ AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid", AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value" });

  it("are never a callable tool, and a registry agent keeps its own computer and browser whatever its tools list", () => {
    const settings = { team, config };
    for (const [browser, tools] of [["allow", []], ["off", ["workspace_browser"]]] as const) {
      const [entry] = parseRegistry({ agents: [{ ...binding("filed", { mode: "asker", approverUserIds: [], computer: "allow", browser }), profile: { tools: ["docs_search", ...commandIds, ...tools] } }] }).agents as [HostEntry];
      expect(specRefusal(entry, settings)).toBeUndefined();
      expect(agentSpec(entry, settings).capabilities.tools).toEqual(["docs_search"]);
      expect([entry.agent.approvalPolicy.computer, entry.agent.approvalPolicy.browser]).toEqual(["allow", browser]);
    }
  });

  it("pass a seat record's decode and every data zone only while the box has no network, and Files still needs a zone that keeps memory", async () => {
    const switches = [...commandIds, "workspace_browser"];
    const decoded = decodeRecord110(recordBytes("seat-1", 1, switches), { isSeat: true, allowedRooms: ["chan-listed"], templateCeiling: team.tools });
    expect(decoded.record.tools).toEqual(["docs_search", ...switches]);
    const zone = { name: "zone-one", connectors: ["catalog"], groups: [], publicTools: false, memory: false };
    expect(dataZone(["catalog"], switches, 0, [zone])?.name).toBe("zone-one");
    // That rule stands on the box carrying nothing out. Giving the box a network (ADR 0081) fails here first, so the
    // zone rule in connections/profile.ts must change with it.
    const config = testConfig();
    const box = buildSpec({ image: testImage, imageId: testImage, isolation: "container", uid: 1000, gid: 1000, inheritedEnvKeys: [], command: "true", cwd: "/workspace", mounts: { thread: "/srv/ws/t" },
      limits: config.limits, owner: config.owner, instance: "0123456789abcdef01234567", conversation: conversationHash(Buffer.alloc(32, 7), { agentId: "a", roomId: "r", threadId: "t" }) });
    expect([box.NetworkDisabled, box.HostConfig.NetworkMode, box.HostConfig.Dns, box.HostConfig.ExtraHosts]).toEqual([true, "none", [], []]);
    // The browser box as the browser itself asks for it: its renderer, the real box driver and the daemon's record
    // of what was created, so a network added anywhere on the browser's path fails here too.
    const root = realpathSync(mkdtempSync(join(tmpdir(), "page-browser-")));
    try {
      const browser = testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root, SANDBOX_RUNNER_BROWSER_IMAGE: testImage, SANDBOX_RUNNER_BROWSER_TIMEOUT_SECONDS: "1" });
      const image = { ref: testImage, id: testImage, inheritedEnvKeys: [] };
      const docker = new FakeDocker();
      docker.behaviour = { exitCode: 0, hang: false, stdout: png, stderr: "" };
      await browserRenderer(new BoxDriver({ config: browser, image, browserImage: image, docker }), browser).render({ conversation: { agentId: "a", roomId: "r", threadId: "t" }, kind: "html", page: Buffer.from("<p>Synthetic</p>").toString("base64") });
      const page = docker.created[0];
      expect([page?.NetworkDisabled, page?.HostConfig.NetworkMode, page?.HostConfig.Dns, page?.HostConfig.ExtraHosts]).toEqual([true, "none", [], []]);
    } finally { rmSync(root, { recursive: true, force: true }); }
    expect(() => dataZone(["catalog"], ["workspace_files"], 0, [zone])).toThrow("connection-needs-own-agent");
  });
});
