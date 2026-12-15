import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { agentFields, agentInputs, approvedSiteLines, canonicalEntry, completeAgent, FieldProblem, fieldRefusal, internetOfferDisplay, maxAgentHosts, offeredModes, switchTools } from "./agent-fields.ts";
import { agentDetails, type InternetView } from "./agent-state.ts";
import { agentDetail, agentList, agentOffer, Malformed, shapes } from "./agent-views.ts";
import { switchTools as catalogueSwitches } from "../tools/catalogue.ts";
import { canonicalEntry as engineCanonicalEntry, maxAgentHosts as engineMaxAgentHosts } from "../workspace/egress-policy.ts";

const skills = { ids: ["example"], commit: "c".repeat(40) };
const model = { provider: "demo", id: "family/model" };
const choices = { shapes, offer: async () => ({ skillsCommit: skills.commit, skills: skills.ids }), routes: async () => [{ id: "demo/family/model" }] };

describe("shared agent form values", () => {
  it("round trips only editable fields, preserving arrays, browser ask and internet settings", async () => {
    const askerScope = { mode: "selected_users", userIds: ["member"] };
    const roomScope = { mode: "channels_only", roomIds: ["room"], onlyListedRooms: true };
    const approvalPolicy = { computer: "ask", computerRoomIds: [], browser: "ask", internet: "allow-list", allowList: ["docs.example.com", "*.example.org"] };
    const profile = { name: "Example", instructions: "Brief", tools: ["docs_read"], skills, model };
    const limits = { running: 2, perHour: 5, perDay: 20 };
    const agent = { roomScope, askerScope, approvalPolicy };
    const input = await agentInputs({
      agent: { ...agent, userId: "bot", approvalPolicy: { ...approvalPolicy, fullInternetCommandApproval: "conversation", networkedCommandFiles: "conversation" } },
      profile, limits, credentialGroups: ["private"],
    }, choices);
    expect(input).toEqual({
      askers: askerScope, rooms: ["room"], "room-mode": "channels_only", "only-listed-rooms": "on", commands: "ask", "command-rooms": [],
      browser: "ask", internet: "approved-sites", "approved-sites": ["docs.example.com", "*.example.org"],
      name: "Example", "instructions-file": "Brief", tools: ["docs_read"], skills: ["example"], model: "demo/family/model", limits: "2,5,20",
    });
    const { body } = await agentFields("example", false, input, {}, choices);
    expect(isDeepStrictEqual(body, { agent, profile, limits })).toBe(true);
    // Absent internet fields read as Off with an empty list; absent onlyListedRooms fails closed as "on".
    const defaults = await agentInputs({ agent: { roomScope: { mode: "channels_only", roomIds: ["room"] }, askerScope } }, choices);
    expect(defaults).toMatchObject({ commands: "off", browser: "off", internet: "off", "approved-sites": [], "only-listed-rooms": "on" });
    const legacyEmpty = await agentInputs({ agent: { roomScope: { mode: "channels_and_dm", roomIds: [] }, askerScope } }, choices);
    expect(legacyEmpty).toMatchObject({ "only-listed-rooms": "on" });
    const explicitOpen = await agentInputs({ agent: { roomScope: { mode: "channels_and_dm", roomIds: [], onlyListedRooms: false }, askerScope } }, choices);
    expect(explicitOpen).toMatchObject({ "only-listed-rooms": "off" });
    // Deselecting the last room on a legacy ["r1"] agent keeps onlyListedRooms: true instead of widening.
    const clearedLegacy = completeAgent(
      (await agentFields("example", false, { rooms: [] }, {}, choices)).body,
      { roomScope: { mode: "channels_only", roomIds: ["r1"] } },
    );
    expect(clearedLegacy).toEqual({ agent: { roomScope: { mode: "channels_only", roomIds: [], onlyListedRooms: true } } });
    const merged = completeAgent(
      (await agentFields("example", false, { internet: "public" }, {}, choices)).body,
      { approvalPolicy: { mode: "named_approvers", approverUserIds: ["reviewer"], browser: "ask", allowList: ["docs.example.com"], fullInternetCommandApproval: "conversation", networkedCommandFiles: "conversation" } },
    );
    expect(merged).toEqual({
      agent: {
        approvalPolicy: {
          mode: "named_approvers", approverUserIds: ["reviewer"], browser: "ask",
          internet: "full", allowList: ["docs.example.com"], fullInternetCommandApproval: "conversation", networkedCommandFiles: "conversation",
        },
      },
    });
  });

  it("rejects document objects in form selections and accepts them from a file", async () => {
    const profile = { skills: { ...skills, commit: "d".repeat(40) }, model: { ...model, id: "not-offered" } };
    const askers = { mode: "selected_users", userIds: ["member"] };
    const { body } = await agentFields("example", false, { askers }, { profile }, choices);
    expect(isDeepStrictEqual(body, { agent: { askerScope: askers }, profile })).toBe(true);
    const problems = await Promise.all(Object.entries(profile).map(([flag, value]) =>
      agentFields("example", false, { [flag]: value }, {}, choices).then(() => undefined, (error: unknown) => error instanceof FieldProblem && error.field)));
    expect(problems).toEqual(["skills", "model"]);
  });

  it("bounds refusal fields after discarding malformed and overlong paths", () => {
    const paths = Array.from({ length: 32 }, (_, i) => "agent.field" + String(i));
    paths[0] = "a".repeat(64);
    const names = ["not.a.path.", "a".repeat(65), ...paths, "extra"];
    expect(fieldRefusal("token-agent-registry-invalid", names, shapes)).toBe(`Check these agent fields (${paths.join(", ")}).`);
  });

  it("keeps all switch tools out of ordinary choices and offers each mode independently, failing closed on old or malformed offers", () => {
    expect(switchTools).toEqual(catalogueSwitches);
    expect(offeredModes(["workspace_commands"])).toEqual({ commands: ["off", "ask"], browser: ["off"], internet: ["off"] });
    expect(offeredModes(["workspace_commands_unasked", "workspace_browser"])).toEqual({ commands: ["off", "allow"], browser: ["off", "ask", "allow"], internet: ["off"] });
    expect(offeredModes(["workspace_browser"], { mode: "allow-list" })).toEqual({ commands: ["off"], browser: ["off", "ask", "allow"], internet: ["off", "approved-sites"] });
    expect(offeredModes(["workspace_commands"], { mode: "full" })).toEqual({ commands: ["off", "ask"], browser: ["off"], internet: ["off", "approved-sites", "public"] });
    for (const bad of [undefined, null, {}, { mode: "bogus" }, { mode: 1 }, "public"]) {
      expect(offeredModes(["workspace_commands", "workspace_browser"], bad).internet).toEqual(["off"]);
    }
    const baseOffer = { tools: ["docs_read"], toolEntries: [{ id: "docs_read", name: "Docs", effect: "read" }], skillsCommit: "", skills: [], skillEntries: [] };
    expect(agentOffer({ ...baseOffer, internet: { mode: "allow-list", hosts: ["docs.example.com"] } }).internet).toEqual({ mode: "allow-list", hosts: ["docs.example.com"] });
    for (const bad of [{}, { internet: null }, { internet: { mode: "public" } }, { internet: { mode: "allow-list", hosts: "docs.example.com" } },
      { internet: { mode: "allow-list", hosts: Array.from({ length: 1001 }, (_, i) => `h${i}.example.com`) } }]) {
      expect(() => agentOffer({ ...baseOffer, ...bad })).toThrow(Malformed);
    }
  });

  it("matches the engine's canonicalEntry and maxAgentHosts across public, IDN, wildcard and refused host inputs", async () => {
    expect(maxAgentHosts).toBe(engineMaxAgentHosts);
    const sample = [
      "Bücher.Example.com", "xn--bcher-kva.example.com", "DOCS.Example.COM.", "ＥＸＡＭＰＬＥ.com", "*.Example.com", "0x1.example.com",
      "https://example.com", "example.com/path", "example.com:443", "user@example.com", "93.184.215.14", "0x7f.1", "10.0.0.0/8",
      "[::1]", "intranet", "localhost", "printer.local", "metadata.google.internal", "1.0.0.127.in-addr.arpa", "router.home.arpa",
      "docs.example", "site.test", "example.invalid", "hidden.onion", "-bad.example.com", "a..example.com", "*.com", "*.*.example.com",
      "docs.*.example.com", "example.com#frag", "a\x00.example.com", "", "a".repeat(64) + ".example.com",
    ];
    expect(sample.map(canonicalEntry)).toEqual(sample.map(engineCanonicalEntry));
    expect(approvedSiteLines("# heading\n  DOCS.Example.COM.  # inline\r\n\n*.Example.org\n")).toEqual(["DOCS.Example.COM.", "*.Example.org"]);
    expect(approvedSiteLines("example.com#frag")).toEqual(["example.com#frag"]);
    const maxList = Array.from({ length: maxAgentHosts }, (_, i) => `Host-${i}.Example.com.`);
    const { body } = await agentFields("example", false, { internet: "approved-sites", "approved-sites": maxList }, {}, choices);
    expect(body).toEqual({ agent: { approvalPolicy: { internet: "allow-list", allowList: maxList.map((host) => host.toLowerCase().slice(0, -1)) } } });
    await expect(agentFields("example", false, { "approved-sites": [...maxList, "extra.example.com"] }, {}, choices)).rejects.toMatchObject({ field: "approved-sites" });
    await expect(agentFields("example", false, { "approved-sites": ["Docs.Example.com", "docs.example.com."] }, {}, choices)).rejects.toMatchObject({ field: "approved-sites" });
    await expect(agentFields("example", false, { "approved-sites": ["Bücher.Example.com", "xn--bcher-kva.example.com"] }, {}, choices)).rejects.toMatchObject({ field: "approved-sites" });
  });

  it("shows greyed options, accurate Full approval help text and effective limit lines from the server offer", () => {
    const none = internetOfferDisplay(undefined, "public", ["docs.example.com"]);
    expect(none.offered).toEqual(["off"]);
    expect(none.unavailable).toEqual([
      { value: "approved-sites", label: "Approved sites", reason: "Not allowed on this server." },
      { value: "public", label: "Public internet", reason: "Not allowed on this server." },
    ]);
    expect(none.limitLine).toBe("Internet: Public internet. This server allows no internet, so this agent stays offline.");

    const allow = internetOfferDisplay({ mode: "allow-list", hosts: ["docs.example.com"] }, "public", ["docs.example.com"]);
    expect(allow.offered).toEqual(["off", "approved-sites"]);
    expect(allow.unavailable).toEqual([{ value: "public", label: "Public internet", reason: "Not allowed on this server." }]);
    expect(allow.limitLine).toBe("Internet: Public internet. This server allows at most Approved sites, so this agent uses its approved sites.");
    expect(allow.hostLimitNote).toBe("This server limits approved sites to its allowed host list.");
    expect(internetOfferDisplay({ mode: "allow-list" }, "public", []).limitLine)
      .toBe("Internet: Public internet. This server allows at most Approved sites, and this agent has no approved sites, so it stays offline.");

    const full = internetOfferDisplay({ mode: "full" }, "public", []);
    expect(full.offered).toEqual(["off", "approved-sites", "public"]);
    expect(full.unavailable).toEqual([]);
    expect(full.limitLine).toBeUndefined();
    const publicNote = full.options.find((one) => one.value === "public")?.note ?? "";
    expect(publicNote).not.toMatch(/\bevery\b/i);
    expect(publicNote).toMatch(/conversation/i);
    expect(publicNote).toMatch(/browser/i);
  });

  it("reads optional Internet status in agent views, distinguishes configured vs effective access, and omits malformed observations", () => {
    const base = {
      id: "example", source: "admin", revision: 2, token: "set", custody: "sealed-db",
      agent: {
        agent: {
          agentId: "example", userId: "bot",
          roomScope: { mode: "channels_only", roomIds: ["room"] },
          approvalPolicy: { mode: "asker", approverUserIds: [], internet: "full", allowList: ["secret.example.com"] },
        },
      },
    };
    const absent = agentDetail(base, "example");
    expect(absent.internet).toBeUndefined();
    expect(agentDetails(absent).some((line) => line.startsWith("Internet:"))).toBe(false);
    expect(agentList({ items: [base] })[0]?.internet).toBeUndefined();
    expect(JSON.stringify(absent) + agentDetails(absent).join("\n")).not.toContain("secret.example.com");

    const valid: readonly [InternetView, string][] = [
      [{ setting: "none", effective: "none", reason: "internet-off", sites: 0 }, "Internet: Off. This agent stays offline."],
      [{ setting: "full", effective: "none", reason: "host-internet-off", sites: 0 }, "Internet: Public internet. This server allows no internet, so this agent stays offline."],
      [{ setting: "full", effective: "allow-list", reason: "host-internet-limited", sites: 2 }, "Internet: Public internet. This server allows at most Approved sites, so this agent uses its approved sites (2)."],
      [{ setting: "full", effective: "none", reason: "host-internet-limited", sites: 0 }, "Internet: Public internet. This server allows at most Approved sites, and this agent has no usable approved sites, so it stays offline."],
      [{ setting: "allow-list", effective: "allow-list", reason: "host-internet-limited", sites: 1 }, "Internet: Approved sites. This server limits this agent to 1 approved site."],
      [{ setting: "allow-list", effective: "none", reason: "host-internet-limited", sites: 0 }, "Internet: Approved sites. This server allows none of this agent's approved sites, so this agent stays offline."],
      [{ setting: "full", effective: "none", reason: "agent-stopped", sites: 0 }, "Internet: Public internet. This agent is not running."],
      [{ setting: "full", effective: "none", reason: "connector-unverified", sites: 0 }, "Internet: Public internet. The engine has not checked the connector yet. Access stays off until the check passes."],
      [{ setting: "full", effective: "none", reason: "connector-attached", sites: 0 }, "Internet: Public internet. The connector zone keeps commands offline and blocks interactive browsing. An operator can review the zone's --sandbox setting."],
      [{ setting: "full", effective: "none", reason: "runner-egress-unavailable", sites: 0 }, "Internet: Public internet. Internet egress is unavailable on the runner, so this agent stays offline."],
      [{ setting: "full", effective: "none", reason: "internet-revoke-pending", sites: 0 }, "Internet: Public internet. Internet access is being revoked, so this agent stays offline for now."],
      [{ setting: "allow-list", effective: "allow-list", sites: 2 }, "Internet: Approved sites. Active for 2 approved sites."],
      [{ setting: "full", effective: "full", sites: 0 }, "Internet: Public internet. Active for this agent."],
    ];
    for (const [internet, sentence] of valid) {
      const row = { ...base, internet };
      const detail = agentDetail(row, "example");
      expect(detail.internet).toEqual(internet);
      expect(agentList({ items: [row] })[0]?.internet).toEqual(internet);
      expect(agentDetails(detail)).toContain(sentence);
      expect(JSON.stringify(detail) + agentDetails(detail).join("\n")).not.toContain("secret.example.com");
    }

    const malformed: readonly unknown[] = [
      null, "full", {},
      { setting: "allow-list", effective: "allow-list", sites: 1, hosts: ["leak.example.com"] },
      { setting: "allow-list", effective: "allow-list", sites: ["leak.example.com"] },
      { setting: "allow-list", effective: "allow-list", sites: 0 },
      { setting: "full", effective: "full", sites: 1 },
      { setting: "none", effective: "full", sites: 0 },
      { setting: "full", effective: "full", reason: "host-internet-off", sites: 0 },
      { setting: "allow-list", effective: "allow-list", reason: "internet-revoke-pending", sites: 1 },
      { setting: "full", effective: "allow-list", sites: 1 },
      { setting: "none", effective: "none", reason: "host-internet-off", sites: 0 },
      { setting: "full", effective: "none", reason: "internet-off", sites: 0 },
      { setting: "full", effective: "none", reason: "future-reason", sites: 0 },
    ];
    for (const bad of malformed) {
      const detail = agentDetail({ ...base, internet: bad }, "example");
      expect(detail.id).toBe("example");
      expect(detail.internet).toBeUndefined();
      const lines = agentDetails(detail);
      expect(lines.some((line) => line.startsWith("Internet:"))).toBe(false);
      expect(JSON.stringify(detail) + lines.join("\n")).not.toMatch(/leak\.example\.com|secret\.example\.com|future-reason/);
    }
  });

  it.each([
    ["askers", { mode: "selected_users", userIds: [] }, "Pick at least one person, or choose Everyone."],
    ["limits", "2,5", "Give three whole numbers: at once (1 to 50), per hour and per day."],
    ["model", "demo/gone", "Choose an available model route."],
    ["browser", "always", "Choose off, ask or allow for the browser."],
    ["internet", "full", "Choose off, approved-sites or public for internet."],
    ["approved-sites", ["https://example.com"], "Give up to 100 distinct public hosts or *.wildcards."],
  ] as const)("attaches the correction to %s", async (field, value, formMessage) => {
    await expect(agentFields("example", true, { [field]: value }, {}, choices)).rejects.toMatchObject({ field, formMessage });
  });
});
