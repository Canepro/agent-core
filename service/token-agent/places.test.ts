import { describe, expect, it } from "vitest";
import { postgresPlaceStore } from "./place-store.ts";
import {
  allowedBotRoles, applyPeerReply, assertDynamicBudgets, botAccountRefusal, classifyClaim, createClaimGate, effectiveLimits, fitReport, HARD_MAX_MODEL_ROUTES,
  HARD_MAX_PLACES, HARD_REPORT_CAP_BYTES, LEGACY_REPORT_BYTES, LEGACY_REPORT_SEATS, legacyPeer, operatorMaxAgents, operatorMaxFreeSeats, samePeer,
  selectFileEntries, selectFreeSeats, shouldResetPeerState, strictWhole, validatePeerSnapshot, WIRE_MAX_REPORT_SEATS,
} from "./places.ts";
import { fileRegistrySource } from "./registry-source.ts";

describe("dynamic place limits", () => {
  const entry = (agentId: string) => ({ agent: { agentId } });

  it("keeps already-bound file entries when the operator ceiling drops, and refuses only new ones", () => {
    const entries = ["a", "b", "c", "d"].map(entry);
    const selected = selectFileEntries(entries, 2, new Set(["c", "d"]));
    expect(selected.kept.map((one) => one.agent.agentId)).toEqual(["c", "d"]);
    expect(selected.refused.map((one) => one.agent.agentId)).toEqual(["a", "b"]);
    expect(selectFileEntries(entries, 3, new Set(["d"])).kept.map((one) => one.agent.agentId)).toEqual(["a", "b", "d"]);
  });

  it("treats an unset agent ceiling as 50 on a file host and as no operator ceiling on a page host", () => {
    expect(operatorMaxAgents(undefined, false)).toBe(50);
    expect(operatorMaxAgents("", true)).toBeUndefined();
    expect(operatorMaxAgents("40", true)).toBe(40);
    expect(() => operatorMaxAgents("0", false)).toThrow("setting-invalid: TOKEN_AGENT_MAX_AGENTS");
    expect(() => operatorMaxAgents("nope", true)).toThrow("setting-invalid: TOKEN_AGENT_MAX_AGENTS");
    expect(strictWhole(undefined, "TOKEN_AGENT_PAGE_READS_PER_MINUTE", 6, 180, 60)).toBe(60);
    expect(strictWhole("", "TOKEN_AGENT_PAGE_READS_PER_MINUTE", 6, 180, 60)).toBe(60);
  });

  it("requires host.dailyBudget before a dynamic claim can bind and defaults the per-agent ceiling to it", () => {
    expect(() => assertDynamicBudgets({})).toThrow("token-agent-registry-invalid: host.dailyBudget");
    expect(assertDynamicBudgets({ dailyBudgetNanoUsd: 1_000 })).toBe(1_000);
    expect(assertDynamicBudgets({ dailyBudgetNanoUsd: 1_000, maxAgentDailyBudgetNanoUsd: 300 })).toBe(300);
  });

  it("refuses a bot account that is inactive, missing roles, or holding admin", () => {
    expect(botAccountRefusal({ active: true, roles: ["bot"] }, ["bot"])).toBeUndefined();
    expect(botAccountRefusal({ active: true, roles: ["bot", "admin"] }, ["bot", "admin"])).toBe("agent-not-bot");
    expect(botAccountRefusal({ active: false, roles: ["bot"] }, ["bot"])).toBe("agent-not-bot");
    expect(botAccountRefusal({ active: true, roles: undefined }, ["bot"])).toBe("agent-not-bot");
    expect(botAccountRefusal({ active: true, roles: ["bot", "livechat-agent"] }, ["bot"])).toBe("agent-not-bot");
    expect(botAccountRefusal({ active: true, roles: ["bot", "livechat-agent"] }, ["bot", "livechat-agent"])).toBeUndefined();
  });

  it("counts retiring and free-seat rows against the place cap", () => {
    const bots = new Map([["kept", "bot-kept"]]);
    const view = { activeBound: 2, retiringKept: 2, unclaimedFree: 1, maxPlaces: 5, bots, bound: new Set<string>(), declaredFree: new Set<string>() };
    expect(classifyClaim({ seatId: "new-seat", botUserId: "bot-new" }, 0, view)).toBe("capacity-full");
    expect(classifyClaim({ seatId: "new-seat", botUserId: "bot-new" }, 0, { ...view, unclaimedFree: 0, retiringKept: 0 })).toBeUndefined();
    expect(classifyClaim({ seatId: "kept", botUserId: "bot-other" }, 0, { ...view, unclaimedFree: 0, retiringKept: 0, activeBound: 1 })).toBe("seat-collision");
    expect(classifyClaim({ seatId: "Bad", botUserId: "bot-new" }, 0, view)).toBe("seat-id-invalid");
  });

  it("renews a bound seat at the cap and claims a declared free seat without taking another row", () => {
    const atCap = { activeBound: 5, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map([["kept", "bot-kept"]]), bound: new Set(["kept"]), declaredFree: new Set<string>() };
    expect(classifyClaim({ seatId: "kept", botUserId: "bot-kept" }, 0, atCap)).toBeUndefined();
    expect(classifyClaim({ seatId: "kept", botUserId: "bot-other" }, 0, atCap)).toBe("seat-collision");
    expect(classifyClaim({ seatId: "fresh", botUserId: "bot-fresh" }, 0, atCap)).toBe("capacity-full");
    const free = { activeBound: 4, retiringKept: 0, unclaimedFree: 1, maxPlaces: 5, bots: new Map([["free-seat", "bot-free"]]), bound: new Set<string>(), declaredFree: new Set(["free-seat"]) };
    expect(classifyClaim({ seatId: "free-seat", botUserId: "bot-free" }, 0, free)).toBeUndefined();
    expect(classifyClaim({ seatId: "other", botUserId: "bot-other" }, 0, free)).toBe("capacity-full");
  });

  it("parses the bot-role allowlist, always keeps bot, and drops admin", () => {
    expect(allowedBotRoles(undefined)).toEqual(["bot"]);
    expect(allowedBotRoles("")).toEqual(["bot"]);
    expect(allowedBotRoles("admin")).toEqual(["bot"]);
    expect(allowedBotRoles("bot, admin, livechat-agent")).toEqual(["bot", "livechat-agent"]);
    expect(() => allowedBotRoles("Bad Role")).toThrow("setting-invalid: TOKEN_AGENT_ALLOWED_BOT_ROLES");
  });

  it("caps free seats and leaves already-bound file entries when the file is over the ceiling", async () => {
    expect(operatorMaxFreeSeats(undefined)).toBe(50);
    expect(operatorMaxFreeSeats("0")).toBe(0);
    expect(() => operatorMaxFreeSeats("-1")).toThrow("setting-invalid: TOKEN_AGENT_MAX_FREE_SEATS");
    expect(selectFreeSeats(["a", "b", "c"], 2)).toEqual({ kept: ["a", "b"], refused: 1 });
    const entry = (agentId: string) => ({
      agent: { agentId, userId: `user-${agentId}`, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
      tokenFile: `/run/secrets/${agentId}`,
    });
    const logs: Record<string, unknown>[] = [];
    const source = fileRegistrySource(() => ({
      agents: [entry("a"), entry("b")],
      freeSeats: [
        { seatId: "free-a", botUserId: "bot-free-a" },
        { seatId: "free-b", botUserId: "bot-free-b" },
      ],
      host: {},
    }), { maxAgents: 1, maxFreeSeats: 1, boundIds: () => new Set(["b"]), log: (line) => { logs.push(line); } });
    const registry = await source.initial();
    expect(registry.agents.map((one) => one.agent.agentId)).toEqual(["b"]);
    expect(registry.freeSeats?.map((seat) => seat.seatId)).toEqual(["free-a"]);
    expect(logs).toEqual([{ event: "token-agent-over-capacity", activePlaces: 2, maxPlaces: 1, source: "operator" }]);
  });

  it("keeps a store outage off the refusal list and records agent-not-bot until a 2xx clears only what was sent", async () => {
    let retired: boolean | "unavailable" = "unavailable";
    const gate = createClaimGate({ isRetired: () => Promise.resolve(retired) });
    gate.prepare({ activeBound: 0, retiringKept: 0, unclaimedFree: 0, maxPlaces: 5, bots: new Map(), bound: new Set(), declaredFree: new Set() });
    expect(await gate.decide({ seatId: "alpha", botUserId: "bot-alpha", claimId: "claim-1" }, 0)).toBe("retired-store-unavailable");
    expect(gate.peekRefusals()).toEqual([]);
    retired = true;
    expect(await gate.decide({ seatId: "alpha", botUserId: "bot-alpha", claimId: "claim-1" }, 0)).toBe("seat-retired");
    gate.refuse("beta", "agent-not-bot", "claim-2");
    const sent = gate.peekRefusals();
    expect(sent.map((one) => one.reason)).toEqual(["seat-retired", "agent-not-bot"]);
    gate.refuse("gamma", "agent-not-bot", "claim-3");
    gate.acknowledgeRefusals(sent);
    expect(gate.peekRefusals()).toEqual([{ seatId: "gamma", claimId: "claim-3", reason: "agent-not-bot" }]);
  });

  it("deduplicates, prunes dropped claims, caps at 64 oldest-first, and skips queueing below 1.8.0", async () => {
    const gate = createClaimGate({ isRetired: () => Promise.resolve(false) });
    const full = { activeBound: 1, retiringKept: 0, unclaimedFree: 0, maxPlaces: 1, bots: new Map(), bound: new Set<string>(), declaredFree: new Set<string>() };
    gate.prepare(full);
    // Repeated decisions for the same claim stay deduplicated.
    expect(await gate.decide({ seatId: "seat-a", botUserId: "bot-a", claimId: "claim-a" }, 0)).toBe("capacity-full");
    expect(await gate.decide({ seatId: "seat-a", botUserId: "bot-a", claimId: "claim-a" }, 0)).toBe("capacity-full");
    expect(await gate.decide({ seatId: "seat-b", botUserId: "bot-b", claimId: "claim-b" }, 0)).toBe("capacity-full");
    gate.refuse("seat-c", "agent-not-bot", "claim-c");
    expect(gate.peekRefusals()).toHaveLength(3);
    // Pruning drops pre-claim refusals whose claimId left the listing, while keeping post-claim agent-not-bot.
    gate.pruneRefusals(new Set(["claim-b"]));
    expect(gate.peekRefusals().map((one) => one.seatId)).toEqual(["seat-b", "seat-c"]);
    gate.acknowledgeRefusals(gate.peekRefusals());
    // Pushing 70 distinct refusals retains the newest 64 (dropping oldest 6 first).
    for (let i = 0; i < 70; i += 1) {
      await gate.decide({ seatId: `seat-${String(i)}`, botUserId: `bot-${String(i)}`, claimId: `claim-${String(i)}` }, 0);
    }
    const firstBatch = gate.peekRefusals();
    expect(firstBatch).toHaveLength(32);
    expect(firstBatch[0]?.seatId).toBe("seat-6");
    gate.acknowledgeRefusals(firstBatch);
    const secondBatch = gate.peekRefusals();
    expect(secondBatch).toHaveLength(32);
    expect(secondBatch.at(-1)?.seatId).toBe("seat-69");
    gate.acknowledgeRefusals(secondBatch);
    expect(gate.peekRefusals()).toEqual([]);
    // Preparing with queueRefusals: false clears existing entries and skips queueing new ones.
    await gate.decide({ seatId: "seat-x", botUserId: "bot-x", claimId: "claim-x" }, 0);
    expect(gate.peekRefusals()).toHaveLength(1);
    gate.prepare({ ...full, queueRefusals: false });
    expect(gate.peekRefusals()).toEqual([]);
    expect(await gate.decide({ seatId: "seat-x", botUserId: "bot-x", claimId: "claim-x" }, 0)).toBe("capacity-full");
    gate.refuse("seat-y", "agent-not-bot", "claim-y");
    expect(gate.peekRefusals()).toEqual([]);
  });

  it("keeps the previous peer ceilings when a 200 omits them, and resets only on a real version rollback", () => {
    const saved = { ...legacyPeer(["1.8.0"]), maxReportBodyBytes: 1048576, maxReportSeats: 500, adminMaxPlaces: 80 };
    expect(samePeer(applyPeerReply(undefined, saved, ["1.2.0", "1.8.0"]).next, saved)).toBe(true);
    const raised = applyPeerReply({ limits: { maxPlaces: 90 }, peerLimits: { maxReportBodyBytes: 1048576, maxReportSeats: 500, maxModelRoutes: 32 } }, saved, ["1.2.0", "1.8.0"]);
    expect(raised.next.adminMaxPlaces).toBe(90);
    expect(raised.invalid).toEqual([]);
    const bad = applyPeerReply({ limits: { maxPlaces: 0 } }, saved, ["1.2.0", "1.8.0"]);
    expect(bad.next.adminMaxPlaces).toBe(saved.adminMaxPlaces);
    expect(bad.invalid).toEqual(["maxPlaces"]);
    expect(shouldResetPeerState(413, "1.8.0", ["1.8.0"])).toBe(true);
    expect(shouldResetPeerState(400, "1.8.0", ["1.2.0", "1.7.0"])).toBe(true);
    expect(shouldResetPeerState(400, "1.8.0", ["1.2.0", "1.8.0"])).toBe(false);
    expect(shouldResetPeerState(400, "1.8.0", undefined)).toBe(false);
  });

  it("leaves removal rows in a report that no longer fits, and marks the claimed rows it had to skip", () => {
    const removal = { seatId: "leaving", state: "removing", removal: { state: "release-complete" }, advice: "keep" };
    const claimed = ["b", "a", "c"].map((seatId) => ({ seatId, state: "claimed", advice: "x".repeat(400), withheld: ["tool"] }));
    const fitted = fitReport({ seats: [removal, ...claimed] }, { maxBytes: 100_000, maxSeats: 1, rotation: 0, truncatedFlag: true });
    expect(fitted.report.seats.some((seat) => seat.seatId === "leaving")).toBe(true);
    expect(fitted.truncated).toBe(true);
    expect(fitted.report.seatsTruncated).toBe(true);
    expect(fitted.tier).toBe(4);
    expect(fitted.degraded).toBe(false);
    const roomy = fitReport({ seats: [removal] }, { maxBytes: 100_000, maxSeats: 10, rotation: 0, truncatedFlag: true });
    expect(roomy.tier).toBe(0);
    expect(roomy.report.seatsTruncated).toBeUndefined();
  });

  it("accepts a persisted peer snapshot only inside the reply ranges, with at least one known version", () => {
    const known = ["1.2.0", "1.8.0"];
    const good = {
      versions: ["9.9.9", "1.8.0", "1.8.0"], maxReportBodyBytes: HARD_REPORT_CAP_BYTES, maxReportSeats: WIRE_MAX_REPORT_SEATS,
      maxModelRoutes: HARD_MAX_MODEL_ROUTES, adminMaxPlaces: HARD_MAX_PLACES, adminMaxModelRoutes: 1,
    };
    expect(validatePeerSnapshot(good, known)).toEqual({ ...good, versions: ["1.8.0"], maxModelRoutes: HARD_MAX_MODEL_ROUTES });
    expect(validatePeerSnapshot({ ...good, maxReportBodyBytes: LEGACY_REPORT_BYTES }, known)?.maxReportBodyBytes).toBe(LEGACY_REPORT_BYTES);
    expect(validatePeerSnapshot({ ...good, maxReportBodyBytes: LEGACY_REPORT_BYTES - 1 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, maxReportBodyBytes: HARD_REPORT_CAP_BYTES + 1 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, maxReportSeats: LEGACY_REPORT_SEATS - 1 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, maxReportSeats: WIRE_MAX_REPORT_SEATS + 1 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, maxModelRoutes: 31 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, adminMaxPlaces: 0 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, adminMaxModelRoutes: HARD_MAX_MODEL_ROUTES + 1 }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, versions: ["9.9.9"] }, known)).toBeUndefined();
    expect(validatePeerSnapshot({ ...good, versions: "1.8.0" }, known)).toBeUndefined();
    expect(validatePeerSnapshot(null, known)).toBeUndefined();
  });

  it("keeps removal rows inside the byte and seat caps, removing before release-complete", () => {
    const fat = (seatId: string, kind: "removing" | "release-complete") => ({
      seatId, botId: "bot-1", state: kind === "removing" ? "removing" : "retired", availability: "unavailable", reason: "seat-removing",
      allowedRooms: Array.from({ length: 6 }, (_, index) => `room-${seatId}-${String(index)}-${"r".repeat(48)}`),
      allowedTools: Array.from({ length: 6 }, (_, index) => `tool_${String(index)}_${"t".repeat(24)}`),
      toolHealth: "degraded", withheld: Array.from({ length: 4 }, () => ({ tool: "x".repeat(64), reason: "tool-unapproved" })),
      advice: "a".repeat(300), removal: { state: kind, operationId: "00000000-0000-4000-8000-0000000000d1" },
      acceptedVersion: 4, poisonFloor: 0, identity120Seen: false, admittedQuestionSeen: false,
    });
    const slimBytes = Buffer.byteLength(JSON.stringify({ seats: [{ ...fat("m-a", "removing"), withheld: [], allowedRooms: [], allowedTools: [], advice: undefined, toolHealth: undefined }], seatsTruncated: true }), "utf8");
    const seats = [fat("m-b", "removing"), fat("m-a", "removing"), fat("m-c", "removing"), fat("r-b", "release-complete"), fat("r-a", "release-complete")];
    const caps = { maxBytes: slimBytes * 3, maxSeats: 2, rotation: 0, truncatedFlag: true };
    const fitted = fitReport({ seats }, caps);
    const bytes = Buffer.byteLength(JSON.stringify(fitted.report), "utf8");
    expect(bytes).toBeLessThanOrEqual(caps.maxBytes);
    expect(fitted.bytes).toBe(bytes);
    expect(fitted.report.seats.length).toBeLessThanOrEqual(caps.maxSeats);
    expect(fitted.report.seats.length).toBeGreaterThan(0);
    expect(fitted.truncated).toBe(true);
    expect(fitted.report.seatsTruncated).toBe(true);
    expect(fitted.report.seats.map((seat) => seat.seatId)).toEqual(["m-a", "m-b"]);
    expect(fitted.report.seats.every((seat) => seat.removal.state === "removing" && seat.allowedRooms.length === 0 && seat.withheld.length === 0)).toBe(true);
    expect(fitted.report.seats[0]).toMatchObject({ botId: "bot-1", state: "removing", acceptedVersion: 4, poisonFloor: 0, identity120Seen: false, admittedQuestionSeen: false });
    const rotated = fitReport({ seats }, { ...caps, rotation: 1 });
    expect(rotated.report.seats.map((seat) => seat.seatId)).toEqual(["m-b", "m-c"]);
    expect(Buffer.byteLength(JSON.stringify(rotated.report), "utf8")).toBeLessThanOrEqual(caps.maxBytes);
  });

  it("reads a peer row only when it validates, and tells a missing row from a corrupt one", async () => {
    const known = ["1.2.0", "1.8.0"];
    const row = {
      accepted_report_versions: ["nope", "1.8.0"], max_report_body_bytes: HARD_REPORT_CAP_BYTES, max_report_seats: WIRE_MAX_REPORT_SEATS,
      max_model_routes: 64, admin_max_places: 80, admin_max_model_routes: 40,
    };
    const db = (rows: Record<string, unknown>[]) => ({ query: () => Promise.resolve({ rows, rowCount: rows.length }) });
    const ready = await postgresPlaceStore(db([row]), "agent_memory").readPeer("engine-1", "https://page.invalid", known);
    expect(ready).toMatchObject({ versions: ["1.8.0"], maxReportBodyBytes: HARD_REPORT_CAP_BYTES, adminMaxPlaces: 80 });
    expect(await postgresPlaceStore(db([]), "agent_memory").readPeer("engine-1", "https://page.invalid", known)).toBeUndefined();
    expect(await postgresPlaceStore(db([{ ...row, max_report_body_bytes: 10 }]), "agent_memory").readPeer("engine-1", "https://page.invalid", known)).toBe("invalid");
    expect(await postgresPlaceStore(db([{ ...row, accepted_report_versions: ["nope"] }]), "agent_memory").readPeer("engine-1", "https://page.invalid", known)).toBe("invalid");
  });

  it("caps effective places by the retire reserve and the operator ceiling", () => {
    const peer = { ...legacyPeer(), maxReportBodyBytes: 1048576, maxReportSeats: 500, adminMaxPlaces: 500, maxModelRoutes: 64 };
    const capped = effectiveLimits(peer, 30, 32, 100);
    expect(capped.effectiveMaxPlaces).toBe(30);
    expect(capped.effectiveReportSeats).toBe(500);
    const open = effectiveLimits({ ...peer, adminMaxPlaces: 500 }, undefined, undefined, 100);
    expect(open.effectiveMaxPlaces).toBe(495);
  });

  it("strips advice, then withheld tools, then unclaimed rows, one tier at a time", () => {
    const advised = { seatId: "a", state: "claimed", advice: "x".repeat(400) };
    const withoutAdvice = Buffer.byteLength(JSON.stringify({ seats: [{ seatId: "a", state: "claimed" }] }), "utf8");
    const tier1 = fitReport({ seats: [advised] }, { maxBytes: withoutAdvice + 8, maxSeats: 5, rotation: 0, truncatedFlag: true });
    expect(tier1.tier).toBe(1);
    expect(tier1.report.seats[0]).not.toHaveProperty("advice");
    expect(tier1.degraded).toBe(false);
    const withheld = { seatId: "a", state: "claimed", withheld: ["tool-".padEnd(300, "t")] };
    const cleared = Buffer.byteLength(JSON.stringify({ seats: [{ seatId: "a", state: "claimed", withheld: [] }] }), "utf8");
    const tier2 = fitReport({ seats: [withheld] }, { maxBytes: cleared + 8, maxSeats: 5, rotation: 0, truncatedFlag: true });
    expect(tier2.tier).toBe(2);
    expect(tier2.report.seats[0]?.withheld).toEqual([]);
    const claimed = { seatId: "c", state: "claimed" };
    const provisioned = { seatId: "p", state: "provisioned", allowedRooms: ["r".repeat(64)] };
    const onlyClaimed = Buffer.byteLength(JSON.stringify({ seats: [claimed] }), "utf8");
    const tier3 = fitReport({ seats: [claimed, provisioned] }, { maxBytes: onlyClaimed + 8, maxSeats: 5, rotation: 0, truncatedFlag: true });
    expect(tier3.tier).toBe(3);
    expect(tier3.report.seats.map((seat) => seat.seatId)).toEqual(["c"]);
  });

  it("returns tier 4 and degraded when even an empty report is over the byte cap", () => {
    const over = fitReport({ seats: [{ seatId: "a", state: "claimed" }], note: "x".repeat(200) }, { maxBytes: 30, maxSeats: 10, rotation: 0, truncatedFlag: true });
    expect(over.tier).toBe(4);
    expect(over.degraded).toBe(true);
    expect(over.bytes).toBeGreaterThan(30);
  });
});
