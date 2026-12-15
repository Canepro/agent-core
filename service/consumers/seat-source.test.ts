import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SEAT_HEAD_PATH } from "../seats/transport.ts";
import { seal } from "../secrets/types.ts";
import { createSeatSourceConsumer } from "./seat-source.ts";

// The page-record consumer the token route reads each agent's record through (seat-source.ts, used by
// token-agent/main.ts). The sealed workspace bearer is revealed only here, on the request it signs; a redirect or an
// oversized answer is refused before anything is parsed. A regression leaks the bearer to another origin through a
// redirect or lets a huge answer be buffered and parsed. Every id and value is synthetic.

const WORKSPACE_ORIGIN = "https://workspace.synthetic.invalid";
const ENGINE_ID = "engine-demo-1";

/** One published 1.1.0 record for `seat-1`, as the page serves it. */
const record = JSON.stringify({
  contractVersion: "1.1.0",
  id: "seat-1",
  version: 1,
  updatedAt: "2026-11-25T00:00:00Z",
  name: "Demo Docs Seat",
  instructions: "Answer concise questions from public docs only.",
  model: { provider: "openrouter", id: "synthetic-model" },
  tools: ["docs_search", "docs_read"],
  skills: { commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ids: ["guide-research"] },
  memory: { retentionDays: 7 },
  limits: { perPersonHour: 10, perPersonDay: 50, dailySpendUsd: 5 },
  status: "published",
  chat: { claim: "11111111-1111-4111-8111-111111111111", rooms: ["room-public-1"] },
});

/** The page's head envelope around `record` for the request it answers. */
const headEnvelope = (requestId: string): Buffer => Buffer.from(JSON.stringify({
  contractVersion: "1.1.0",
  requestId,
  engineId: ENGINE_ID,
  seatId: "seat-1",
  seatState: "claimed",
  kind: "head",
  headVersion: 1,
  version: 1,
  digest: createHash("sha256").update(record).digest("hex"),
  bytes: record,
}), "utf8");

describe("the guarded seat-source consumer", () => {
  it("reveals the sealed workspace bearer token strictly inside the consumer and enforces origin, redirect, and size bounds", async () => {
    const rawToken = `synthetic-seat-bearer-${randomUUID()}`;
    const secret = seal(rawToken);
    let capturedAuth: string | null = null;
    let capturedRedirect: RequestRedirect | undefined;

    const consumer = createSeatSourceConsumer({
      workspaceUrl: WORKSPACE_ORIGIN,
      boundWorkspaceOrigin: WORKSPACE_ORIGIN,
      engineId: ENGINE_ID,
      token: secret,
      transport: async (input, init) => {
        const headers = new Headers(init?.headers);
        capturedAuth = headers.get("authorization");
        capturedRedirect = init?.redirect;
        const reqId = headers.get("x-request-id") ?? randomUUID();
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        expect(url.pathname).toBe(SEAT_HEAD_PATH);
        return new Response(new Uint8Array(headEnvelope(reqId)), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const evaluated = await consumer.fetchHead("seat-1", {
      isSeat: true,
      allowedRooms: ["room-public-1"],
      templateCeiling: ["docs_search", "docs_read"],
      seatAllowedTools: ["docs_search", "docs_read"],
    });
    expect(evaluated.ok).toBe(true);
    expect(capturedAuth).toBe(`Bearer ${rawToken}`);
    expect(capturedRedirect).toBe("error");

    // Redirect responses are refused.
    const redirecting = createSeatSourceConsumer({
      workspaceUrl: WORKSPACE_ORIGIN,
      boundWorkspaceOrigin: WORKSPACE_ORIGIN,
      engineId: ENGINE_ID,
      token: secret,
      transport: async () => new Response(null, { status: 302, headers: { location: "https://other.invalid" } }),
    });
    await expect(
      redirecting.fetchHead("seat-1", { isSeat: true, allowedRooms: ["room-public-1"] }),
    ).rejects.toThrow("redirect-refused");

    // Oversized envelopes are refused BEFORE parse.
    const oversized = createSeatSourceConsumer({
      workspaceUrl: WORKSPACE_ORIGIN,
      boundWorkspaceOrigin: WORKSPACE_ORIGIN,
      engineId: ENGINE_ID,
      token: secret,
      transport: async () => new Response("x".repeat(100 * 1024), { status: 200 }),
    });
    await expect(
      oversized.fetchHead("seat-1", { isSeat: true, allowedRooms: ["room-public-1"] }),
    ).rejects.toThrow("envelope-too-large");
  });
});
