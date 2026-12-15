import { Agent } from "@mastra/core/agent";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { answer } from "../run.ts";
import { scriptedModel } from "../test/fake-model.ts";
import { asker, memoryLedger } from "../test/ledger.ts";
import { answerLinkHosts, type ToolName } from "./catalogue.ts";
import { teamTools } from "./index.ts";

// A room message's permalink in an answer (catalogue.ts room tools, run.ts answer): clickable only when
// AGENT_CORE_ROCKETCHAT_WEB_HOST names the workspace's web host, and disarmed into inline code when it is unset. The
// token route builds its link hosts the same way (token-agent/spec.ts). A regression either leaves every room link
// dead for a configured workspace or makes a link clickable that no setting vouched for. Every value is synthetic.

const appUrl = "http://app.invalid";
const secret = "synthetic-shared-value";
const permalink = "https://chat.example.invalid/channel/ops?msg=msg-42";
const roomTools: ToolName[] = ["docs_search", "docs_read", "rocketchat_room_read", "rocketchat_room_search"];

/** One answer that searches a room and cites the found message's permalink, under the given web host setting. */
async function roomAnswer(webHost?: string): Promise<string> {
  const config = loadConfig({
    AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent",
    AGENT_CORE_ROCKETCHAT_APP_SECRET: secret,
    AGENT_CORE_ROCKETCHAT_APP_URL: appUrl,
    AGENT_CORE_OPENROUTER_API_KEY: "synthetic-router-value",
    ...(webHost !== undefined && { AGENT_CORE_ROCKETCHAT_WEB_HOST: webHost }),
  });
  const tools = teamTools(roomTools, config, () => Promise.reject(new Error("direct fetch unused when scopedRead is supplied")), {
    ledger: memoryLedger(),
    log: () => undefined,
    scopedRead: async (...args) => {
      const [op] = args;
      expect(op).toBe("rooms");
      return Response.json({
        ok: true,
        room: { id: "room-public-1", name: "ops", type: "c" },
        coverage: { scanned: 5, returned: 1, oldestAt: "2026-11-24T10:00:00.000Z", since: null, stopReason: "count" },
        messages: [{ id: "msg-42", author: "eng1", isBot: false, isIntegration: false, createdAt: "2026-11-24T12:00:00.000Z", permalink, text: "Error 502 came up here" }],
      });
    },
  });
  const scripted = scriptedModel([
    { toolCalls: [{ name: "rocketchat_room_search", input: { room: "#ops", terms: ["502"] } }] },
    { text: `Error 502 came up in [the ops note](${permalink}) (${permalink}).` },
  ]);
  const agent = new Agent({
    id: "room-link-test",
    name: "Room Link Test",
    instructions: "Test agent",
    model: scripted.model as unknown as ConstructorParameters<typeof Agent>[0]["model"],
    tools,
  });
  const replies: Record<string, unknown>[] = [];
  await answer(
    {
      agent,
      appUrl,
      secret,
      fetch: (_url, init) => {
        replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>);
        return Promise.resolve(Response.json({ ok: true }));
      },
      maxSteps: 5,
      deadlineMs: 20_000,
      linkHosts: answerLinkHosts(roomTools, config),
      roomLimits: { maxCalls: config.roomCallsPerQuestion, maxMessages: config.roomMessagesPerQuestion },
      log: () => undefined,
      flushMs: 0,
      retryDelaysMs: [],
    },
    { replyId: "rep-room-1", roomId: "room-public-1", threadId: "thr-room-1", question: "Has error 502 come up?", user: { id: asker.userId, username: asker.username } },
  );
  const finalReply = replies.find((r) => r["done"] === true);
  if (finalReply === undefined) throw new Error("missing final reply");
  return String(finalReply["text"]);
}

describe("room permalinks in an answer", () => {
  it("stay clickable when the workspace web host is set and are disarmed when it is unset", async () => {
    const withHost = await roomAnswer("chat.example.invalid");
    expect(withHost).toContain(`[the ops note](${permalink})`);
    expect(withHost).not.toContain(`\`${permalink}\``);

    const withoutHost = await roomAnswer();
    expect(withoutHost).not.toContain(`](${permalink})`);
    expect(withoutHost).toContain(`\`${permalink}\``);
  });
});
