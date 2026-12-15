import { describe, expect, it } from "vitest";
import type { Presence } from "./presence.ts";
import { settleRetirement } from "./retire.ts";

const presence = { stop: () => undefined, finished: Promise.resolve(), state: { running: 0, working: 0 } } as unknown as Presence;

describe("retirement settlement", () => {
  it("stays pending when file approvals do not withdraw, and does not end the token", async () => {
    let revoked = false;
    const outcome = await settleRetirement("alpha", {
      presence,
      revoke: () => { revoked = true; return Promise.resolve("revoked"); },
      withdrawApprovals: () => Promise.resolve(false),
    });
    expect(outcome).toEqual({ agentId: "alpha", outcome: "pending", reason: "approvals-withdraw-failed" });
    expect(revoked).toBe(false);
  });

  it("releases the seat once the withdrawal lands and the token ends", async () => {
    const outcome = await settleRetirement("alpha", {
      presence,
      revoke: () => Promise.resolve("already-invalid"),
      withdrawApprovals: () => Promise.resolve(true),
    });
    expect(outcome).toEqual({ agentId: "alpha", outcome: "released", token: "already-invalid" });
  });
});
