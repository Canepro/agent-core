import { describe, expect, it } from "vitest";
import { idsFromName } from "./agent-name.ts";
import { typedNames } from "../token-agent/ingress.ts";

describe("an agent ID made from its name", () => {
  it("is what people type after /agent, fits the ID's 41 characters with its suffix, and stays out of the Agents page's dyn- IDs", () => {
    const [first] = idsFromName("Help Desk (EU)", 1);
    expect(first).toBe("help-desk-eu");
    expect(typedNames({ agent: { agentId: "other", username: "bot" }, slashAlias: "x", profile: { name: "Help Desk (EU)" } } as Parameters<typeof typedNames>[0])).toContain(first);
    const long = idsFromName("a".repeat(39) + " b", 2);
    expect(long).toEqual(["a".repeat(39) + "-b", "a".repeat(39) + "-2"]);
    expect(idsFromName("a".repeat(39) + " 2", 3)).toEqual(["a".repeat(39) + "-2", "a".repeat(39) + "-3"]);
    expect(idsFromName("Dyn 7", 2)).toEqual(["dyn-7-agent", "dyn-7-2"]);
    expect(idsFromName("Dyn", 3)).toEqual(["dyn", "dyn-2-agent", "dyn-3-agent"]);
    expect(idsFromName("¿?", 3)).toEqual([]);
  });
});
