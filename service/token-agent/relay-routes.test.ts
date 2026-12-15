import { describe, expect, it } from "vitest";
import { parseRegistry } from "./model.ts";
import { relayRoutes, shortcutFlags } from "./relay-routes.ts";

// The relay app's optional name overrides from the host's token agents (relay-routes.ts): the same input always gives
// the same text, an override reaches only an agent the host runs, never takes another agent's name, and a name the
// relay would refuse stops here. All ids are synthetic.

const entry = (agentId: string, userId: string, slashAlias?: string) => ({
  agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
  tokenFile: `/run/secrets/${agentId}`, ...(slashAlias === undefined ? {} : { slashAlias }),
});

describe("the relay's routes from the host's agents", () => {
  it("prints only the overrides, in one order whatever the input's, and an empty map when there are none", () => {
    const agents = parseRegistry({ agents: [entry("scout-token", "bot-scout"), entry("buddy-token", "bot-buddy", "buddy")] }).agents;
    const synced = relayRoutes(agents, { support: "scout-token", qa: "buddy-token" });
    expect(synced).toEqual({ routes_json: JSON.stringify({ qa: "buddy-token", support: "scout-token" }) });
    expect(relayRoutes([...agents].reverse(), { qa: "buddy-token", support: "scout-token" })).toEqual(synced);
    // An override may repeat its own agent's name; with none, the relay sends every name to the engine as typed.
    expect(JSON.parse(relayRoutes(agents, { buddy: "buddy-token" }).routes_json)).toEqual({ buddy: "buddy-token" });
    expect(relayRoutes(agents)).toEqual({ routes_json: "{}" });
  });

  it("refuses an override to an agent it does not run, onto another agent's name or id, or a name the relay refuses", () => {
    const agents = parseRegistry({ agents: [entry("scout-token", "bot-scout"), entry("buddy-token", "bot-buddy", "buddy")] }).agents;
    expect(() => relayRoutes(agents, { qa: "gamma-token" })).toThrow("relay-route-unknown-agent");
    expect(() => relayRoutes(agents, { buddy: "scout-token" })).toThrow("relay-route-conflict");
    expect(() => relayRoutes(agents, { "scout-token": "buddy-token" })).toThrow("relay-route-conflict");
    expect(() => relayRoutes(agents, { "Q A": "buddy-token" })).toThrow("relay-route-invalid");
  });

  it("keeps an exact id for its own agent whatever the registry's order, though another agent's alias spells it", () => {
    const pair = [entry("qa", "bot-qa", "qa-own"), entry("buddy", "bot-buddy", "qa")];
    for (const order of [pair, [...pair].reverse()]) {
      const agents = parseRegistry({ agents: order }).agents;
      expect(() => relayRoutes(agents, shortcutFlags(["--shortcut", "qa=buddy"]))).toThrow("relay-route-conflict");
      expect(relayRoutes(agents, shortcutFlags(["--shortcut", "qa=qa"]))).toEqual({ routes_json: JSON.stringify({ qa: "qa" }) });
    }
  });

  it("reads --shortcut flags into a Map, refusing one name given for two agents, __proto__, and a malformed flag", () => {
    expect([...shortcutFlags(["--shortcut", "qa=buddy-token", "--shortcut", "qa=buddy-token", "--shortcut", "support=scout-token"])]).toEqual([["qa", "buddy-token"], ["support", "scout-token"]]);
    expect(() => shortcutFlags(["--shortcut", "qa=buddy-token", "--shortcut", "qa=scout-token"])).toThrow("relay-route-conflict");
    expect(() => shortcutFlags(["--shortcut", "__proto__=buddy-token"])).toThrow("relay-route-invalid");
    for (const flags of [["--shortcut"], ["--short", "qa=buddy-token"], ["--shortcut", "qa"], ["--shortcut", "qa=a=b"]]) expect(() => shortcutFlags(flags)).toThrow("relay-route-usage");
  });
});
