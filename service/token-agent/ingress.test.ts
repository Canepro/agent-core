import { describe, expect, it } from "vitest";
import { slashNameFor } from "./ingress.ts";
import { parseRegistry } from "./model.ts";

// The name about_me tells people to type after /agent (ingress.ts slashNameFor), checked against the same resolution
// the relay door uses. All ids and names are synthetic.

function entry(agentId: string, extra: Record<string, unknown> = {}) {
  return {
    agent: { agentId, userId: `bot-${agentId}`, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_and_dm", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
    tokenFile: `/run/secrets/${agentId}`, ...extra,
  };
}

describe("the slash name about_me gives", () => {
  it("is the operator's alias, else the page name's slug when it names this agent alone, else the agent id", () => {
    const { agents } = parseRegistry({ agents: [
      entry("aliased", { slashAlias: "desk", profile: { name: "Front Desk" } }),
      entry("weather", { profile: { name: "Weather Bot" } }),
      entry("docs", { profile: { name: "Docs Helper" } }),
      // Its page name is another agent's id, then another agent's username, then nothing a slug can hold.
      entry("clash-id", { profile: { name: "Docs" } }),
      entry("clash-user", { profile: { name: "Docs Bot" } }),
      entry("symbols", { profile: { name: "!!!" } }),
      entry("too-long", { profile: { name: "word ".repeat(20) } }),
      entry("plain"),
    ] });
    const names = Object.fromEntries(agents.map((one) => [one.agent.agentId, slashNameFor(one, agents)]));
    expect(names).toEqual({
      // "weather-bot" is both weather's page name and weather's own username: it still names weather alone.
      aliased: "desk", weather: "weather-bot", docs: "docs-helper",
      "clash-id": "clash-id", "clash-user": "clash-user", symbols: "symbols", "too-long": "too-long", plain: "plain",
    });
    // Two agents with one page name: the slug names neither, so each keeps its id.
    const twins = parseRegistry({ agents: [entry("one", { profile: { name: "Twin" } }), entry("two", { profile: { name: "Twin" } })] }).agents;
    expect(twins.map((one) => slashNameFor(one, twins))).toEqual(["one", "two"]);
  });
});
