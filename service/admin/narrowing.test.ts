import { describe, expect, it } from "vitest";
import { classify, meet, narrows, NOTHING } from "./narrowing.ts";

// Whole-change narrowing and lattice-meet invariants for agent Internet and Browser Ask.
const doc = (approvalPolicy: Record<string, unknown>, tools: readonly string[] = ["docs_search"]) => ({
  agent: { approvalPolicy: { mode: "asker", approverUserIds: [], ...approvalPolicy } },
  profile: { tools: [...tools] },
});

describe("agent narrowing for Internet, site lists and Browser Ask", () => {
  it.each([
    ["canonical host equivalence is same", doc({ internet: "allow-list", allowList: ["Docs.Example.Com."] }), doc({ internet: "allow-list", allowList: ["docs.example.com"] }), "same"],
    ["removing a site narrows", doc({ internet: "allow-list", allowList: ["a.example.com", "b.example.com"] }), doc({ internet: "allow-list", allowList: ["A.Example.Com"] }), "narrows"],
    ["adding a site widens", doc({ internet: "allow-list", allowList: ["a.example.com"] }), doc({ internet: "allow-list", allowList: ["a.example.com", "b.example.com"] }), "widens"],
    ["replacing a site is mixed", doc({ internet: "allow-list", allowList: ["a.example.com"] }), doc({ internet: "allow-list", allowList: ["b.example.com"] }), "mixed"],
    ["wildcard swap fails closed as mixed", doc({ internet: "allow-list", allowList: ["*.example.com"] }), doc({ internet: "allow-list", allowList: ["api.example.com"] }), "mixed"],
    ["allow-list to full clearing sites widens (not mixed)", doc({ internet: "allow-list", allowList: ["a.example.com"] }), doc({ internet: "full" }), "widens"],
    ["full to allow-list adding sites widens (not mixed, never narrows)", doc({ internet: "full" }), doc({ internet: "allow-list", allowList: ["a.example.com"] }), "widens"],
    ["full to allow-list with commands on fails closed as widens", doc({ computer: "ask", internet: "full", allowList: ["a.example.com"] }), doc({ computer: "ask", internet: "allow-list", allowList: ["a.example.com"] }), "widens"],
    ["full to allow-list with Browser Ask relaxes site approval", doc({ computer: "off", browser: "ask", internet: "full", allowList: ["a.example.com"] }), doc({ computer: "off", browser: "ask", internet: "allow-list", allowList: ["a.example.com"] }), "widens"],
    ["full to allow-list with Browser Allow relaxes site approval", doc({ computer: "off", browser: "allow", internet: "full", allowList: ["a.example.com"] }), doc({ computer: "off", browser: "allow", internet: "allow-list", allowList: ["a.example.com"] }), "widens"],
    ["full to allow-list with both tools off narrows", doc({ computer: "off", browser: "off", internet: "full", allowList: ["a.example.com"] }), doc({ computer: "off", browser: "off", internet: "allow-list", allowList: ["a.example.com"] }), "narrows"],
    ["allow-list to none with computer ask and no files narrows", doc({ computer: "ask", internet: "allow-list", allowList: ["a.example.com"] }), doc({ computer: "ask", internet: "none" }), "narrows"],
    ["allow-list to none with computer ask and workspace_files fails closed", doc({ computer: "ask", internet: "allow-list", allowList: ["a.example.com"] }, ["docs_search", "workspace_files"]), doc({ computer: "ask", internet: "none" }, ["docs_search", "workspace_files"]), "widens"],
    ["allow-list to none while adding a site is mixed", doc({ computer: "off", internet: "allow-list", allowList: ["a.example.com"] }), doc({ computer: "off", internet: "none", allowList: ["a.example.com", "b.example.com"] }), "mixed"],
    ["browser allow to ask narrows", doc({ browser: "allow" }), doc({ browser: "ask" }), "narrows"],
    ["enabling thread grants with connectors widens", doc({}), doc({ connectorWorkspaceApproval: "conversation" }), "widens"],
    ["removing thread grants with connectors narrows", doc({ connectorWorkspaceApproval: "conversation" }), doc({}), "narrows"],
    ["browser ask to off narrows", doc({ browser: "ask" }), doc({ browser: "off" }), "narrows"],
    ["browser off to ask widens", doc({ browser: "off" }), doc({ browser: "ask" }), "widens"],
    ["browser ask to allow widens", doc({ browser: "ask" }), doc({ browser: "allow" }), "widens"],
    ["unknown internet mode fails closed", doc({ internet: "full" }), doc({ internet: "unbounded" }), "widens"],
    ["malformed allowList host fails closed", doc({ internet: "allow-list", allowList: ["a.example.com"] }), doc({ internet: "allow-list", allowList: ["http://a.example.com"] }), "widens"],
    ["unknown computer mode on downgrade fails closed", doc({ internet: "full", computer: "ask" }), doc({ internet: "none", computer: "mystery" }), "widens"],
  ] as const)("%s", (_name, before, after, expected) => {
    expect(classify("agent", before, after)).toBe(expected);
  });

  it("keeps the meet invariant across site intersections, Browser Ask and fail-closed conflicts", () => {
    const a = doc({ browser: "allow", internet: "allow-list", allowList: ["a.example.com", "b.example.com"] });
    const b = doc({ browser: "ask", internet: "allow-list", allowList: ["b.example.com", "c.example.com"] });
    const shared = meet("agent", a, b);
    expect(shared).toMatchObject({ agent: { approvalPolicy: { browser: "ask", internet: "allow-list", allowList: ["b.example.com"] } } });
    expect([narrows("agent", a, shared), narrows("agent", b, shared)]).toEqual([true, true]);

    // Disjoint site lists drop to none when commands are off, and NOTHING when offline would unlock computer: "allow".
    const left = doc({ computer: "off", internet: "allow-list", allowList: ["a.example.com"] });
    const right = doc({ computer: "off", internet: "allow-list", allowList: ["b.example.com"] });
    const offline = meet("agent", left, right);
    expect(offline).toMatchObject({ agent: { approvalPolicy: { internet: "none", allowList: [] } } });
    expect([narrows("agent", left, offline), narrows("agent", right, offline)]).toEqual([true, true]);

    expect(meet("agent", doc({ computer: "allow", internet: "allow-list", allowList: ["a.example.com"] }), doc({ computer: "allow", internet: "allow-list", allowList: ["b.example.com"] }))).toBe(NOTHING);
    expect(meet("agent", a, doc({ internet: "allow-list", allowList: ["not a host"] }))).toBe(NOTHING);
  });
});

const zoneDoc = (zones: readonly Record<string, unknown>[]) => ({ zones: [...zones] });
const baseZone = (extra: Record<string, unknown> = {}) => ({
  name: "catalog-zone", connectors: ["catalog"], groups: [], publicTools: false, memory: false, ...extra,
});

describe("connector_zones narrowing for sandbox", () => {
  it.each([
    ["omitted sandbox is same", zoneDoc([baseZone()]), zoneDoc([baseZone()]), "same"],
    ["omitted to explicit false is same", zoneDoc([baseZone()]), zoneDoc([baseZone({ sandbox: false })]), "same"],
    ["explicit false to omitted is same", zoneDoc([baseZone({ sandbox: false })]), zoneDoc([baseZone()]), "same"],
    ["enabled to enabled is same", zoneDoc([baseZone({ sandbox: true })]), zoneDoc([baseZone({ sandbox: true })]), "same"],
    ["omitted to enabled widens", zoneDoc([baseZone()]), zoneDoc([baseZone({ sandbox: true })]), "widens"],
    ["explicit false to enabled widens", zoneDoc([baseZone({ sandbox: false })]), zoneDoc([baseZone({ sandbox: true })]), "widens"],
    ["enabled to explicit false narrows", zoneDoc([baseZone({ sandbox: true })]), zoneDoc([baseZone({ sandbox: false })]), "narrows"],
    ["enabled to omitted narrows", zoneDoc([baseZone({ sandbox: true })]), zoneDoc([baseZone()]), "narrows"],
    ["removing a connector while enabling sandbox is mixed", zoneDoc([baseZone({ connectors: ["catalog", "wiki"] })]), zoneDoc([baseZone({ connectors: ["catalog"], sandbox: true })]), "mixed"],
    ["disabling sandbox while adding a connector is mixed", zoneDoc([baseZone({ connectors: ["catalog"], sandbox: true })]), zoneDoc([baseZone({ connectors: ["catalog", "wiki"] })]), "mixed"],
    ["removing a sandbox-enabled zone narrows", zoneDoc([baseZone({ sandbox: true })]), zoneDoc([]), "narrows"],
    ["malformed sandbox value fails closed as widens", zoneDoc([baseZone({ sandbox: true })]), zoneDoc([baseZone({ sandbox: "yes" })]), "widens"],
  ] as const)("%s", (_name, before, after, expected) => {
    expect(classify("connector_zones", before, after)).toBe(expected);
  });

  it("keeps the meet invariant for connector_zones sandbox", () => {
    const on = zoneDoc([baseZone({ sandbox: true })]);
    const off = zoneDoc([baseZone()]);
    const shared = meet("connector_zones", on, off);
    expect(shared).toEqual(off);
    expect([narrows("connector_zones", on, shared), narrows("connector_zones", off, shared)]).toEqual([true, true]);

    const widerOn = zoneDoc([baseZone({ connectors: ["catalog", "wiki"], sandbox: true })]);
    const bothOn = meet("connector_zones", on, widerOn);
    expect(bothOn).toEqual(on);
    expect([narrows("connector_zones", on, bothOn), narrows("connector_zones", widerOn, bothOn)]).toEqual([true, true]);

    const invalid = zoneDoc([baseZone({ sandbox: "yes" })]);
    const dropped = meet("connector_zones", on, invalid);
    expect(dropped).toEqual(zoneDoc([]));
    expect([narrows("connector_zones", on, dropped), narrows("connector_zones", invalid, dropped)]).toEqual([true, true]);
  });
});

describe("agent narrowing for roomScope and onlyListedRooms", () => {
  const scopeDoc = (roomScope: Record<string, unknown>) => ({ agent: { roomScope } });

  it.each([
    ["unrestricted to restricted narrows", scopeDoc({ mode: "channels_and_dm", roomIds: [], onlyListedRooms: false }), scopeDoc({ mode: "channels_and_dm", roomIds: ["r1"], onlyListedRooms: true }), "narrows"],
    ["restricted to unrestricted widens", scopeDoc({ mode: "channels_and_dm", roomIds: ["r1"], onlyListedRooms: true }), scopeDoc({ mode: "channels_and_dm", roomIds: [], onlyListedRooms: false }), "widens"],
    ["legacy empty list to explicit unrestricted widens", scopeDoc({ mode: "channels_only", roomIds: [] }), scopeDoc({ mode: "channels_only", roomIds: [], onlyListedRooms: false }), "widens"],
    ["legacy non-empty list to legacy empty list narrows", scopeDoc({ mode: "channels_only", roomIds: ["r1"] }), scopeDoc({ mode: "channels_only", roomIds: [] }), "narrows"],
    ["legacy non-empty list to explicit empty restricted list narrows", scopeDoc({ mode: "channels_only", roomIds: ["r1"] }), scopeDoc({ mode: "channels_only", roomIds: [], onlyListedRooms: true }), "narrows"],
    ["shrinking restricted list narrows", scopeDoc({ mode: "channels_and_dm", roomIds: ["r1", "r2"], onlyListedRooms: true }), scopeDoc({ mode: "channels_and_dm", roomIds: ["r1"], onlyListedRooms: true }), "narrows"],
  ] as const)("%s", (_name, before, after, expected) => {
    expect(classify("agent", before, after)).toBe(expected);
  });

  it("keeps the meet invariant across restricted and unrestricted room scopes", () => {
    const open = scopeDoc({ mode: "channels_and_dm", roomIds: [], onlyListedRooms: false });
    const listed = scopeDoc({ mode: "channels_and_dm", roomIds: ["r1", "r2"], onlyListedRooms: true });
    const narrow = meet("agent", open, listed);
    expect(narrow).toEqual(listed);
    expect([narrows("agent", open, narrow), narrows("agent", listed, narrow)]).toEqual([true, true]);
  });
});
