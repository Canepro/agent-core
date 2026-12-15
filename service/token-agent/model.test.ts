import { describe, expect, it } from "vitest";
import { parseRegistry, roomCeilingEnv } from "./model.ts";

describe("the host room limit", () => {
  it("refuses the old settings and empty limits with migration advice", () => {
    expect(() => roomCeilingEnv({ TOKEN_AGENT_CLAIMED_ROOMS: "" })).toThrow("Rename TOKEN_AGENT_CLAIMED_ROOMS to TOKEN_AGENT_ROOM_CEILING");
    expect(() => parseRegistry({ agents: [], claimedRooms: [] })).toThrow("Rename claimedRooms to roomCeiling");
    expect(() => parseRegistry({ agents: [], freeSeats: [{ allowedRooms: [] }] })).toThrow("freeSeats[].allowedRooms: Remove it");
    const advice = "setting-invalid: TOKEN_AGENT_ROOM_CEILING. Leave it unset for no limit, or list at least one room.";
    expect(() => roomCeilingEnv({ TOKEN_AGENT_ROOM_CEILING: " " })).toThrow(advice);
    expect(() => parseRegistry({ agents: [], roomCeiling: [] })).toThrow("setting-invalid: TOKEN_AGENT_REGISTRY. roomCeiling: Leave it unset for no limit, or list at least one room.");
  });

  it("accepts up to 500 distinct room ids, with the registry first and no limit by default", () => {
    const env = roomCeilingEnv({ TOKEN_AGENT_ROOM_CEILING: "chan-a, chan-b" });
    expect(parseRegistry({ agents: [] }).roomCeiling).toBeUndefined();
    expect(parseRegistry({ agents: [] }, env).roomCeiling).toEqual(["chan-a", "chan-b"]);
    const exact = Array.from({ length: 500 }, (_, i) => `room-${String(i)}`);
    expect(parseRegistry({ agents: [], roomCeiling: exact }, env).roomCeiling).toEqual(exact);
    for (const roomCeiling of [["x", "x"], ["bad room!"], [...exact, "extra"]]) {
      expect(() => parseRegistry({ agents: [], roomCeiling })).toThrow("setting-invalid");
    }
  });
});

describe("parseRegistry start-only fields", () => {
  it("refuses a registry naming retiring or held agents, which only a source's start gives the host", () => {
    for (const field of ["retiring", "held"]) expect(() => parseRegistry({ agents: [], [field]: [] })).toThrow("token-agent-registry-invalid");
  });
});

describe("parseRegistry profile.model.address", () => {
  const entry = (address: string) => ({
    agent: {
      agentId: "guide", userId: "bot-guide-1", username: "guide.bot", ownerUserId: "owner-1", status: "active", tokenState: "present",
      roomScope: { mode: "channels_only", roomIds: ["chan-a"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "default-seat" },
    },
    profile: { model: { provider: "local", id: "guide-small", address } },
    tokenFile: "/run/agent-core/guide.token",
  });

  it("refuses an address holding user info with the shared rule's fixed code, naming the field and never the value", () => {
    let error: unknown;
    try { parseRegistry({ agents: [entry("https://synthetic-user:synthetic-key@models.example.test/v1")] }); } catch (thrown) { error = thrown; }
    expect(String(error)).toBe("Error: token-agent-registry-invalid: agents.0.profile.model.address (model-address-holds-credential)");
    expect(parseRegistry({ agents: [entry("https://models.example.test/v1")] }).agents[0]?.profile?.model?.address).toBe("https://models.example.test/v1");
  });
});
