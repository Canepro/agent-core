import { RequestContext } from "@mastra/core/request-context";
import { describe, expect, it } from "vitest";
import type { Definition } from "../connections/listing.ts";
import { liveClass, strictPolicy, type ConnectorPolicy, type ToolClass } from "../connectors/registry.ts";
import type { ActingTool, ConnectorRuntime, RegistrationState, RegistrationView } from "../connectors/runtime.ts";
import { serverError } from "../connections/client.ts";
import { connectorApprovalBlocks, connectorApprovalText, renderArguments } from "../token-agent/approval-blocks.ts";
import { type ActiveConnectorRule, captureQueue, connectorGate, judgeConnectorRule, staleRules } from "../token-agent/connector-gate.ts";
import { conversationKey } from "../tools/rocketchat.ts";
import { registerDerived, releaseDerived } from "../secrets/registered.ts";
import { approvalDesk } from "../token-agent/approval.ts";
import type { ConnectorGate } from "../token-agent/connector-gate.ts";
import type { TokenAgent } from "../token-agent/model.ts";
import type { Presence, Turn } from "../token-agent/presence.ts";
import type { TurnSink } from "../token-agent/reply-sink.ts";
import type { RocketChatTransport } from "../token-agent/transport.ts";
import { connectorArgsSha256, connectorScopes, connectorSubject, connectorSubjectKey } from "./connector-subject.ts";
import type { Consumed, WorkspaceActionStore } from "./store.ts";
import { isReplayRefused, runIdKey } from "./workspace.ts";

// A connector tool as an approval card's subject (ADR 0072 P3) and its card, at the engine's own seam: the arguments
// made canonical and hashed, the key a card and a rule carry, the choices each class and policy offer, the card's
// argument block made inert and held to TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES, the rules a registry change ends, and
// the gate's single-use attempt. Every id, name and value is synthetic.

const definition: Definition = { name: "update", description: "Changes a record", inputSchema: { type: "object", properties: { term: { type: "string", maxLength: 4000 }, note: { type: "string", maxLength: 100 } }, required: ["term"] } };
const tool = (cls: ToolClass, policy: Partial<ConnectorPolicy> = {}): ActingTool => ({
  toolId: "connection_catalog_update", registrationId: "00000000-0000-4000-8000-000000000001", connector: "catalog", host: "mcp.example.com", tool: "update", digest: "a".repeat(64),
  class: cls, policy: { ...strictPolicy, ...policy }, credentialMode: "shared", credentialGeneration: 1, endpoint: "https://mcp.example.com/mcp", mayAct: true, definition,
  arguments: { term: { type: "string", maxLength: 4000 }, note: { type: "string", maxLength: 100 } },
});
const card = (rendered: string, offered = new Set<"once" | "thread" | "room">(["once"])) =>
  ({ agentId: "acts-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", offered, hours: 24, connector: "catalog", host: "mcp.example.com", tool: "update", class: "ask-once" as const, approvers: "askerOnly" as const, rendered });
const zwsp = "\u200B";
const ctx = { agentId: "acts-agent", roomId: "chan-1", threadId: "thread-1", requesterUserId: "userAsker1" };

describe("a connector call as an approval subject", () => {
  it("hashes the same canonical arguments whatever their key order, drops an optional null, and binds the subject key to registration, tool, digest, credential mode and generation and personal sign-in", () => {
    const subject = connectorSubject(() => tool("ask"), 3072);
    const one = subject.canonical({ toolName: "connection_catalog_update", args: { term: "alpha", note: null }, context: ctx });
    const two = subject.canonical({ toolName: "connection_catalog_update", args: { term: "alpha" }, context: ctx });
    expect(one).toEqual(two);
    expect(one).toEqual({ ok: true, args: { term: "alpha" }, argsSha256: connectorArgsSha256(tool("ask"), { term: "alpha" }, ctx) });
    expect(subject.canonical({ toolName: "connection_catalog_update", args: { term: "beta" }, context: ctx })).not.toEqual(one);
    expect(subject.canonical({ toolName: "connection_catalog_update", args: { other: "x" }, context: ctx })).toEqual({ ok: false, reason: "arguments-refused" });
    expect(connectorSubject(() => undefined, 3072).canonical({ toolName: "connection_catalog_update", args: {}, context: ctx })).toEqual({ ok: false, reason: "tool-unavailable" });
    // The hash binds the call's agent, room, thread and asker: without them there is no card.
    expect(subject.canonical({ toolName: "connection_catalog_update", args: { term: "alpha" } })).toEqual({ ok: false, reason: "context-missing" });
    const key = connectorSubjectKey(tool("ask"));
    expect(key).toBe(connectorSubjectKey(tool("ask"), null));
    expect(new Set([key, connectorSubjectKey({ ...tool("ask"), digest: "b".repeat(64) }), connectorSubjectKey({ ...tool("ask"), tool: "other" }),
      connectorSubjectKey({ ...tool("ask"), registrationId: "00000000-0000-4000-8000-000000000002" }), connectorSubjectKey(tool("ask"), "personal-token-1"),
      connectorSubjectKey({ ...tool("ask"), credentialGeneration: 2 }), connectorSubjectKey({ ...tool("ask"), credentialMode: "none" })]).size).toBe(7);
  });

  it("changes args_sha256 with every field ADR 0072 binds: endpoint, tool, digest, arguments, agent, room, thread, asker, credential mode and generation, personal sign-in", () => {
    const base = connectorArgsSha256(tool("ask"), { term: "alpha" }, ctx);
    const variants = [
      connectorArgsSha256({ ...tool("ask"), endpoint: "https://mcp.example.com/other" }, { term: "alpha" }, ctx),
      connectorArgsSha256({ ...tool("ask"), registrationId: "00000000-0000-4000-8000-000000000002" }, { term: "alpha" }, ctx),
      connectorArgsSha256({ ...tool("ask"), tool: "other" }, { term: "alpha" }, ctx),
      connectorArgsSha256({ ...tool("ask"), digest: "b".repeat(64) }, { term: "alpha" }, ctx),
      connectorArgsSha256(tool("ask"), { term: "beta" }, ctx),
      connectorArgsSha256(tool("ask"), { term: "alpha" }, { ...ctx, agentId: "other-agent" }),
      connectorArgsSha256(tool("ask"), { term: "alpha" }, { ...ctx, roomId: "chan-2" }),
      connectorArgsSha256(tool("ask"), { term: "alpha" }, { ...ctx, threadId: "thread-2" }),
      connectorArgsSha256(tool("ask"), { term: "alpha" }, { ...ctx, requesterUserId: "userOther2" }),
      connectorArgsSha256({ ...tool("ask"), credentialMode: "none" }, { term: "alpha" }, ctx),
      connectorArgsSha256({ ...tool("ask"), credentialGeneration: 2 }, { term: "alpha" }, ctx),
      connectorArgsSha256(tool("ask"), { term: "alpha" }, ctx, "personal-token-1"),
    ];
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it("offers once only for ask-once, free-read and the nobody policy, a conversation for ask, and the room for routine only under roomStandingOnShared", () => {
    const offered = (one: ActingTool | undefined) => [...connectorScopes(one)];
    expect(offered(tool("ask-once"))).toEqual(["once"]);
    expect(offered(tool("free-read"))).toEqual(["once"]);
    expect(offered(tool("ask"))).toEqual(["once", "thread"]);
    expect(offered(tool("ask", { roomStandingOnShared: true }))).toEqual(["once", "thread"]);
    expect(offered(tool("routine"))).toEqual(["once", "thread"]);
    expect(offered(tool("routine", { roomStandingOnShared: true }))).toEqual(["once", "thread", "room"]);
    expect(offered(tool("routine", { roomStandingOnShared: true, approvers: "nobody" }))).toEqual(["once"]);
    expect(offered(undefined)).toEqual(["once"]);
    const rule = (one: ActingTool) => connectorSubject(() => one, 3072).standing({ toolName: one.toolId, targetPath: "" });
    expect(rule(tool("ask"))).toEqual({ kind: "connector-tool", subjectKey: connectorSubjectKey(tool("ask")), registrationId: tool("ask").registrationId });
    expect([rule(tool("ask-once")), rule(tool("free-read")), rule(tool("routine", { approvers: "nobody" }))]).toEqual([undefined, undefined, undefined]);
  });

  it("runs a relaxed class only while its connector's policy option allows it, else the default its server's claims give", () => {
    const readOnly: Definition = { ...definition, annotations: { readOnlyHint: true } };
    const destructive: Definition = { ...definition, annotations: { destructiveHint: true } };
    expect(liveClass({ class: "free-read", definition }, strictPolicy)).toBe("ask-once");
    expect(liveClass({ class: "free-read", definition }, { ...strictPolicy, freeReadOnNonReadOnly: true })).toBe("free-read");
    expect(liveClass({ class: "free-read", definition: readOnly }, strictPolicy)).toBe("free-read");
    expect(liveClass({ class: "routine", definition: destructive }, strictPolicy)).toBe("ask-once");
    expect(liveClass({ class: "routine", definition: destructive }, { ...strictPolicy, routineOnDestructive: true })).toBe("routine");
    expect(liveClass({ definition: readOnly }, strictPolicy)).toBe("ask");
  });
});

describe("a connector card's argument block (ADR 0072 prerequisite 3)", () => {
  it("escapes every control and bidirectional character inside string tokens as \\u{...}, keeps the pretty-print's own line feeds, and breaks fence runs", () => {
    const rendered = renderArguments({ z: "end", term: "a\u202Eb\u0007c\u2028d", "\u2066key": "```close", nested: { list: [1, "x\ny"] } });
    expect(rendered).toBe([
      "{",
      `  "nested": {`,
      `    "list": [`,
      "      1,",
      `      "x\\ny"`,
      "    ]",
      "  },",
      `  "term": "a\\u{202E}b\\u0007c\\u{2028}d",`,
      `  "z": "end",`,
      `  "\\u{2066}key": "\`${zwsp}\`${zwsp}\`close"`,
      "}",
    ].join("\n"));
    // Nothing unprintable is left raw but the pretty-print's line feeds and inert()'s own zero-width spaces.
    expect(/(?!\u200B)[\p{Cf}\p{Zl}\p{Zp}]|(?!\n)\p{Cc}/u.test(rendered)).toBe(false);
  });

  it("suppresses @all, @here and @username mentions, links and host forms inside the code block, and draws no server text", () => {
    const rendered = renderArguments({ term: "@all @here @asker.one see https://evil.example.com <#room>" });
    expect(rendered).toBe(`{\n  "term": "@${zwsp}all @${zwsp}here @${zwsp}asker.${zwsp}one see https:${zwsp}//evil.${zwsp}example.${zwsp}com <${zwsp}#${zwsp}room>"\n}`);
    const text = connectorApprovalText(card(rendered), new Set());
    expect(text).toContain(`\`\`\`text\n${rendered}\n\`\`\``);
    // Without the room offered, the plain text carries no room line.
    expect(text).not.toContain("Always in this room");
    for (const mention of ["@all", "@here", "@asker"]) expect(text).not.toContain(mention);
    expect(text).not.toContain("Changes a record");
    // The answer's link rule escapes the host's dots too, so the host never renders as a link.
    expect(text.startsWith("Run `update` on catalog (mcp\\.\u200Bexample\\.\u200Bcom) as the shared catalog service account? This call can change, delete or send something in that system, so it asks every time. Only the person who asked can decide. Expires in 24 hours.")).toBe(true);
  });

  it("says under each button of a room-offering card, and in its plain text alike, what it covers: the room approval any arguments until an administrator changes it; and names no service account under --auth none", () => {
    const rendered = renderArguments({ term: "alpha" });
    const room = { ...card(rendered, new Set(["once", "thread", "room"])), class: "routine" as const };
    const words = [
      ["Approve once", "Only this call."],
      ["Approve for this thread", "Lets this tool run with any arguments for your questions in this thread without asking again, for 24 hours."],
      ["Always in this room", "Lets this tool run with any arguments for your questions in any thread of this room without asking again, until an administrator changes the tool or its connector settings."],
    ];
    const text = connectorApprovalText(room, new Set());
    expect(text).toContain("This routine call asks before it runs. Only the person who asked can decide.");
    expect(text.endsWith(words.map(([label, said]) => `${label}: ${said}`).join("\n"))).toBe(true);
    const blocks = connectorApprovalBlocks([], room, "658dc045-4f78-4f8b-b338-f0c9dcec9177", new Set());
    const under = blocks.flatMap((block, at) => block["type"] === "context"
      ? [[(blocks[at - 1]?.["elements"] as { text: { text: string } }[])[0]?.text.text, (block["elements"] as { text: string }[])[0]?.text]] : []);
    expect(under).toEqual(words);
    const thread = connectorApprovalText({ ...room, offered: new Set(["once", "thread"]) }, new Set());
    expect(thread).toContain("This routine call asks before it runs.");
    expect(thread).not.toContain("Always in this room");
    const anonymous = connectorApprovalText({ ...card(rendered), anonymous: true }, new Set());
    expect(anonymous).toMatch(/^Run `update` on catalog \(mcp\\.\u200Bexample\\.\u200Bcom\) without a service account\? /);
    expect(anonymous).not.toContain("as the shared catalog service account");
    // The subject draws it from the tool's credential mode.
    const none = connectorSubject(() => ({ ...tool("ask-once"), credentialMode: "none" }), 3072).card({ toolName: "connection_catalog_update", args: { term: "alpha" }, agentId: "acts-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", appId: "658dc045-4f78-4f8b-b338-f0c9dcec9177", room: false, agentName: "", named: false, hours: 24, steps: [] }, new Set(["once"]), new Set());
    expect(none.msg).toContain("without a service account?");
  });

  it("keeps a card at the 4000-byte TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES bound whole, its code block intact, and refuses one byte more as too-large-to-show", () => {
    const at = (bytes: number) => ({ term: "x".repeat(bytes - Buffer.byteLength(renderArguments({ term: "" }))) });
    const subject = connectorSubject(() => tool("ask-once"), 4000);
    const fits = subject.canonical({ toolName: "connection_catalog_update", args: at(4000), context: ctx });
    expect(fits.ok).toBe(true);
    const rendered = renderArguments(at(4000));
    expect(Buffer.byteLength(rendered)).toBe(4000);
    const blocks = connectorApprovalBlocks([], card(rendered), "658dc045-4f78-4f8b-b338-f0c9dcec9177", new Set());
    const block = blocks.map((one) => one["text"]).find((text) => typeof text === "string" && text.startsWith("Arguments"));
    expect(block).toBe(`Arguments (4000 bytes):\n\`\`\`text\n${rendered}\n\`\`\``);
    expect((String(block).match(/```/g) ?? []).length).toBe(2);
    // Every block of the card together stays inside Rocket.Chat's 10,000-character parse limit.
    expect(JSON.stringify(blocks).length).toBeLessThan(10_000);
    expect(subject.canonical({ toolName: "connection_catalog_update", args: at(4001), context: ctx })).toEqual({ ok: false, reason: "too-large-to-show" });
    expect(() => subject.card({ toolName: "connection_catalog_update", args: at(4001), agentId: "acts-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", appId: "658dc045-4f78-4f8b-b338-f0c9dcec9177", room: false, agentName: "", named: false, hours: 24, steps: [] }, new Set(["once"]), new Set())).toThrow("too-large-to-show");
  });
});

describe("standing rules a registry change ends", () => {
  const state = (policy: string, credential: string, tools: [string, string, ToolClass][]): RegistrationState => ({ connector: "catalog", policy, credential, credentialMode: "shared", credentialGeneration: Number(credential.split(":")[0]),
    tools: new Map(tools.map(([name, digest, cls]) => [name, { digest, class: cls }])) });
  const id = "00000000-0000-4000-8000-000000000001";
  const keyOf = (tool: string, digest: string) => connectorSubjectKey({ registrationId: id, tool, digest, credentialMode: "shared", credentialGeneration: 1 });
  it("ends a removed connector's, a changed policy's or credential's rules whole, and one tool's on a new definition, removal or class", () => {
    const before = new Map([[id, state("p", "1:f", [["update", "a".repeat(64), "routine"], ["note", "b".repeat(64), "ask"], ["keep", "c".repeat(64), "ask"]])]]);
    expect(staleRules(before, new Map())).toEqual([{ registrationId: id, connector: "catalog", reason: "tool-changed" }]);
    expect(staleRules(before, new Map([[id, state("q", "1:f", [])]]))).toEqual([{ registrationId: id, connector: "catalog", reason: "policy-changed" }]);
    expect(staleRules(before, new Map([[id, state("p", "2:g", [])]]))).toEqual([{ registrationId: id, connector: "catalog", reason: "credential-changed" }]);
    expect(staleRules(before, new Map([[id, state("p", "1:f", [["update", "d".repeat(64), "routine"], ["keep", "c".repeat(64), "ask"]])]]))).toEqual([
      { registrationId: id, connector: "catalog", toolId: "connection_catalog_update", subjectKey: keyOf("update", "a".repeat(64)), reason: "tool-changed" },
      { registrationId: id, connector: "catalog", toolId: "connection_catalog_note", subjectKey: keyOf("note", "b".repeat(64)), reason: "tool-changed" },
    ]);
    expect(staleRules(before, new Map([[id, state("p", "1:f", [["update", "a".repeat(64), "ask"], ["note", "b".repeat(64), "ask"], ["keep", "c".repeat(64), "ask"]])]]))).toEqual([
      { registrationId: id, connector: "catalog", toolId: "connection_catalog_update", subjectKey: keyOf("update", "a".repeat(64)), reason: "class-changed" },
    ]);
  });
});

describe("the gate's attempt (ADR 0072 P3)", () => {
  /** A gate over one tool and an action table that holds no card, recording what the run writes. */
  function gateFor(current: () => ActingTool | undefined, consumed: Consumed = { status: "no-card" }, standing: { rules?: { standingId: string; approverUserId: string }[]; held?: (registrationId: string) => boolean } = {}) {
    const recorded: { actionId?: string | undefined; decision: string; outcome: string }[] = [];
    const finished: [string, string][] = [];
    const actions = {
      consumeApproved: (): Promise<Consumed> => Promise.resolve(consumed),
      record: (action: { actionId?: string | undefined }, outcome: string, decision: string) => { recorded.push({ actionId: action.actionId, decision, outcome }); return Promise.resolve(action.actionId ?? ""); },
      finish: (actionId: string, outcome: string) => { finished.push([actionId, outcome]); return Promise.resolve(); },
      connectorRules: () => Promise.resolve(standing.rules ?? []),
      standingActive: () => Promise.resolve(standing.rules !== undefined),
    } as unknown as WorkspaceActionStore;
    const runtime = { acting: current, withheldReason: () => undefined } as unknown as ConnectorRuntime;
    const one = connectorGate({ agentId: "acts-agent", runtime, actions, hours: 24, cardMaxBytes: 1024, listed: () => true, eligible: () => Promise.resolve(true), rolesOf: () => Promise.resolve([]), log: () => undefined, held: standing.held });
    const requestContext = new RequestContext();
    requestContext.set(conversationKey, { roomId: "chan-1", threadId: "thread-1", replyId: "reply-1", userId: "userAsker1", username: "asker-one" });
    requestContext.set(runIdKey, "run-1");
    const plain = { [conversationKey]: requestContext.get(conversationKey), [runIdKey]: "run-1" };
    const context = { requestContext, agent: { toolCallId: "call-1" } };
    return { gate: one.gate, cardIntent: one.cardIntent, recorded, finished, plain, context };
  }
  const digest = "a".repeat(64);

  it("fails closed as a replay when no preflight captured the attempt, and lets a captured free read run once", async () => {
    const free = gateFor(() => tool("free-read"));
    const refused = await free.gate.attempt("connection_catalog_update", digest, { term: "alpha" }, free.context).catch((error: unknown) => error);
    expect(isReplayRefused(refused)).toBe(true);
    expect(await free.gate.require("connection_catalog_update", digest, { term: "alpha" }, free.plain, () => undefined)).toBe(false);
    const attempt = await free.gate.attempt("connection_catalog_update", digest, { term: "alpha" }, free.context);
    expect(attempt).toMatchObject({ decision: "free-read", actionId: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown });
    expect(free.recorded).toEqual([{ actionId: (attempt as { actionId: string }).actionId, decision: "not-needed", outcome: "executing" }]);
    // Single use: the same call again has nothing captured.
    expect(isReplayRefused(await free.gate.attempt("connection_catalog_update", digest, { term: "alpha" }, free.context).catch((error: unknown) => error))).toBe(true);
    // Changed arguments are another attempt, never this one's.
    expect(await free.gate.require("connection_catalog_update", digest, { term: "alpha" }, free.plain, () => undefined)).toBe(false);
    expect(isReplayRefused(await free.gate.attempt("connection_catalog_update", digest, { term: "beta" }, free.context).catch((error: unknown) => error))).toBe(true);
  });

  it("asks for a card on every carded class, refuses before any card through beforeApproval and never throws, and runs no carded call without its card", async () => {
    const carded = gateFor(() => tool("ask-once"));
    expect(await carded.gate.require("connection_catalog_update", digest, { term: "gamma" }, carded.plain, () => undefined)).toBe(true);
    expect(await carded.gate.before("connection_catalog_update", digest, { term: "gamma" }, carded.plain)).toBeUndefined();
    expect(isReplayRefused(await carded.gate.attempt("connection_catalog_update", digest, { term: "gamma" }, carded.context).catch((error: unknown) => error))).toBe(true);
    // A seat or credential refusal, a call too large for its card, and the nobody policy: each a fixed result, no card.
    expect(await carded.gate.require("connection_catalog_update", digest, { term: "delta" }, carded.plain, () => "credential-changed")).toBe(true);
    expect(await carded.gate.before("connection_catalog_update", digest, { term: "delta" }, carded.plain)).toEqual({ proceed: false, output: { error: "This tool is not available right now, so it was not called. Answer without it." }, code: "credential-changed" });
    expect(await carded.gate.require("connection_catalog_update", digest, { term: "\u202E".repeat(200) }, carded.plain, () => undefined)).toBe(true);
    expect(await carded.gate.before("connection_catalog_update", digest, { term: "\u202E".repeat(200) }, carded.plain)).toMatchObject({ proceed: false, code: "too-large-to-show" });
    const nobody = gateFor(() => tool("ask", { approvers: "nobody" }));
    expect(await nobody.gate.require("connection_catalog_update", digest, { term: "epsilon" }, nobody.plain, () => undefined)).toBe(true);
    expect(await nobody.gate.before("connection_catalog_update", digest, { term: "epsilon" }, nobody.plain)).toMatchObject({ proceed: false, code: "no-approvers" });
    // A tool whose definition changed since the answer compiled, and a call nothing checked: refused, never thrown.
    expect(await carded.gate.require("connection_catalog_update", "b".repeat(64), { term: "zeta" }, carded.plain, () => undefined)).toBe(true);
    expect(await carded.gate.before("connection_catalog_update", "b".repeat(64), { term: "zeta" }, carded.plain)).toMatchObject({ proceed: false, code: "tool-needs-reapproval" });
    expect(await carded.gate.before("connection_catalog_update", digest, { term: "eta" }, {})).toMatchObject({ proceed: false, code: "replay-refused" });
  });

  it("runs an approved card's call only under the subject key it was approved for, and closes it as replay-refused otherwise", async () => {
    const approved = gateFor(() => tool("ask-once"), { status: "approved", actionId: "0b6c1f0e-1111-4222-8333-944455556666", subjectKey: connectorSubjectKey(tool("ask-once")) });
    expect(await approved.gate.attempt("connection_catalog_update", digest, { term: "iota" }, approved.context)).toMatchObject({ decision: "approved", fact: "approved-by-click", actionId: "0b6c1f0e-1111-4222-8333-944455556666" });
    const drifted = gateFor(() => ({ ...tool("ask-once"), digest: "b".repeat(64) }), { status: "approved", actionId: "0b6c1f0e-1111-4222-8333-944455556666", subjectKey: connectorSubjectKey(tool("ask-once")) });
    expect(isReplayRefused(await drifted.gate.attempt("connection_catalog_update", "b".repeat(64), { term: "iota" }, drifted.context).catch((error: unknown) => error))).toBe(true);
    expect(drifted.finished).toEqual([["0b6c1f0e-1111-4222-8333-944455556666", "replay-refused"]]);
    const spent = gateFor(() => tool("ask-once"), { status: "refused" });
    expect(isReplayRefused(await spent.gate.attempt("connection_catalog_update", digest, { term: "iota" }, spent.context).catch((error: unknown) => error))).toBe(true);
  });

  it("refuses a free read reclassified to a carded class between its preflight and its run", async () => {
    let cls: ToolClass = "free-read";
    const one = gateFor(() => tool(cls));
    expect(await one.gate.require("connection_catalog_update", digest, { term: "theta" }, one.plain, () => undefined)).toBe(false);
    cls = "ask-once";
    expect(await one.gate.attempt("connection_catalog_update", digest, { term: "theta" }, one.context)).toEqual({ refused: { error: "This tool's approval changed while it waited, so it was not called. Ask again if it is still needed." }, code: "class-changed" });
    expect(one.recorded).toEqual([]);
  });
});

describe("connector standing rules held, reconciled and captured (ADR 0072 P3)", () => {
  const digest = "a".repeat(64);
  function gateWith(standing: { rules?: { standingId: string; approverUserId: string }[]; held?: (registrationId: string) => boolean }) {
    const actions = {
      consumeApproved: (): Promise<Consumed> => Promise.resolve({ status: "no-card" }),
      record: (action: { actionId?: string | undefined }) => Promise.resolve(action.actionId ?? ""),
      finish: () => Promise.resolve(),
      connectorRules: () => Promise.resolve(standing.rules ?? []),
      standingActive: () => Promise.resolve(true),
    } as unknown as WorkspaceActionStore;
    const runtime = { acting: () => tool("ask"), withheldReason: () => undefined } as unknown as ConnectorRuntime;
    const lines: Record<string, unknown>[] = [];
    const one = connectorGate({ agentId: "acts-agent", runtime, actions, hours: 24, cardMaxBytes: 1024, listed: () => true, eligible: () => Promise.resolve(true), rolesOf: () => Promise.resolve([]), log: (line) => { lines.push(line); }, held: standing.held });
    const plain = { [conversationKey]: { roomId: "chan-1", threadId: "thread-1", replyId: "reply-1", userId: "userAsker1", username: "asker-one" }, [runIdKey]: "run-1" };
    return { one, plain, lines };
  }

  it("counts no standing rule of a registration whose withdrawal is pending or failed: the call asks for a card until it lands", async () => {
    const rules = [{ standingId: "rule-1", approverUserId: "userAsker1" }];
    let holding = true;
    const { one, plain } = gateWith({ rules, held: () => holding });
    expect(await one.gate.require("connection_catalog_update", digest, { term: "alpha" }, plain, () => undefined)).toBe(true);
    expect(await one.gate.before("connection_catalog_update", digest, { term: "alpha" }, plain)).toBeUndefined();
    holding = false;
    expect(await one.gate.require("connection_catalog_update", digest, { term: "beta" }, plain, () => undefined)).toBe(false);
  });

  it("lets approval.ts post a connector card only for a call whose preflight chose a card, once", async () => {
    const { one, plain } = gateWith({});
    const argsOf = (term: string) => connectorArgsSha256(tool("ask"), { term }, { agentId: "acts-agent", roomId: "chan-1", threadId: "thread-1", requesterUserId: "userAsker1" });
    expect(one.cardIntent("run-1", "connection_catalog_update", argsOf("gamma"))).toBeUndefined();
    expect(await one.gate.require("connection_catalog_update", digest, { term: "gamma" }, plain, () => undefined)).toBe(true);
    expect(await one.gate.before("connection_catalog_update", digest, { term: "gamma" }, plain)).toBeUndefined();
    expect(one.cardIntent("run-1", "connection_catalog_update", argsOf("gamma"))).toMatchObject({ personalSubject: null, argsSha256: argsOf("gamma") });
    expect(one.cardIntent("run-1", "connection_catalog_update", argsOf("gamma"))).toBeUndefined();
    // A refused call never becomes a card intent.
    expect(await one.gate.require("connection_catalog_update", digest, { term: "delta" }, plain, () => "credential-changed")).toBe(true);
    await one.gate.before("connection_catalog_update", digest, { term: "delta" }, plain);
    expect(one.cardIntent("run-1", "connection_catalog_update", argsOf("delta"))).toBeUndefined();
  });

  it("keeps at most the cap of capture keys, oldest out first, and counts every capture an eviction loses", () => {
    const lost: number[] = [];
    const queue = captureQueue<number>(256, (count) => { lost.push(count); });
    queue.put("key-0", 0);
    queue.put("key-0", 1);
    for (let i = 1; i <= 256; i++) queue.put(`key-${String(i)}`, i);
    expect(queue.size).toBe(256);
    expect(lost).toEqual([2]);
    expect(queue.take("key-0")).toBeUndefined();
    expect(queue.take("key-1")).toBe(1);
    expect(queue.take("key-1")).toBeUndefined();
  });

  it("logs each capture eviction the gate makes, with the agent and the count lost", async () => {
    const { one, plain, lines } = gateWith({});
    for (let i = 0; i <= 256; i++) await one.gate.require("connection_catalog_update", digest, { term: `t${String(i)}` }, plain, () => undefined);
    expect(lines.filter((line) => line["event"] === "connector-capture-evicted")).toEqual([{ event: "connector-capture-evicted", agentId: "acts-agent", lost: 1 }]);
  });

  describe("a start-up or reload check of one rule (judgeConnectorRule)", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const view = (over: Partial<RegistrationView> = {}, tools: Partial<RegistrationView["tools"][number]>[] = [{}]): RegistrationView => ({
      connector: "catalog", policy: strictPolicy, credentialMode: "shared", credentialGeneration: 2,
      tools: tools.map((one) => ({ toolId: "connection_catalog_update", tool: "update", digest, class: "ask", opens: true, ...one })), ...over,
    });
    const keyAt = (credentialGeneration = 2, d = digest) => connectorSubjectKey({ registrationId: id, tool: "update", digest: d, credentialMode: "shared", credentialGeneration });
    const rule = (over: Partial<ActiveConnectorRule> = {}): ActiveConnectorRule => ({ standingId: "rule-1", agentId: "acts-agent", roomId: "chan-1", threadId: "thread-1", scope: "thread",
      registrationId: id, subjectKey: keyAt(), requesterUserId: "userAsker1", approverUserId: "userAsker1", ...over });
    const listed = new Set(["connection_catalog_update"]);

    it("keeps a rule that still fits", () => {
      expect(judgeConnectorRule(rule(), view(), listed)).toBeUndefined();
      expect(judgeConnectorRule(rule({ scope: "room", threadId: undefined }), view({ policy: { ...strictPolicy, roomStandingOnShared: true } }, [{ class: "routine" }]), listed)).toBeUndefined();
    });

    it("ends a rule whose registration is gone, whose tool left the agent or the file or got a new definition, or whose credential was reseeded meanwhile", () => {
      expect(judgeConnectorRule(rule(), undefined, listed)).toEqual({ reason: "tool-changed" });
      expect(judgeConnectorRule(rule({ registrationId: undefined }), view(), listed)).toEqual({ reason: "tool-changed" });
      expect(judgeConnectorRule(rule(), view(), new Set())).toEqual({ reason: "tool-changed", connector: "catalog" });
      // A tool withheld or closed still lists in the file, but one that does not open at all ends its rules.
      expect(judgeConnectorRule(rule(), view({}, [{ opens: false }]), listed)).toEqual({ reason: "tool-changed", connector: "catalog" });
      expect(judgeConnectorRule(rule({ subjectKey: keyAt(2, "c".repeat(64)) }), view(), listed)).toEqual({ reason: "tool-changed", connector: "catalog" });
      expect(judgeConnectorRule(rule({ subjectKey: keyAt(1) }), view(), listed)).toEqual({ reason: "credential-changed", connector: "catalog" });
    });

    it("ends a rule whose tool turned free-read or ask-once, whose scope the live class or policy no longer offers, or whose approver the live policy no longer names", () => {
      const on = (cls: ToolClass) => judgeConnectorRule(rule(), view({}, [{ class: cls }]), listed);
      expect([on("free-read"), on("ask-once")]).toEqual([{ reason: "class-changed", connector: "catalog", toolId: "connection_catalog_update" }, { reason: "class-changed", connector: "catalog", toolId: "connection_catalog_update" }]);
      const room = rule({ scope: "room", threadId: undefined });
      expect(judgeConnectorRule(room, view({}, [{ class: "routine" }]), listed)).toEqual({ reason: "policy-changed", connector: "catalog", toolId: "connection_catalog_update" });
      expect(judgeConnectorRule(room, view({ policy: { ...strictPolicy, roomStandingOnShared: true } }, [{ class: "ask" }]), listed)).toEqual({ reason: "class-changed", connector: "catalog", toolId: "connection_catalog_update" });
      expect(judgeConnectorRule(rule(), view({ policy: { ...strictPolicy, approvers: "nobody" } }), listed)).toEqual({ reason: "policy-changed", connector: "catalog", toolId: "connection_catalog_update" });
      expect(judgeConnectorRule(rule({ approverUserId: "userOther2" }), view(), listed)).toEqual({ reason: "policy-changed", connector: "catalog", toolId: "connection_catalog_update" });
      const named = (namedApprovers: string[]) => view({ policy: { ...strictPolicy, approvers: "named_approvers", namedApprovers } });
      expect(judgeConnectorRule(rule({ approverUserId: "userOther2" }), named(["userAuditor3"]), listed)).toEqual({ reason: "policy-changed", connector: "catalog", toolId: "connection_catalog_update" });
      expect(judgeConnectorRule(rule({ approverUserId: "userOther2" }), named(["userOther2"]), listed)).toBeUndefined();
      // A role approver needs a live lookup: the call-time check keeps judging it.
      expect(judgeConnectorRule(rule({ approverUserId: "userOther2" }), named(["role:auditor"]), listed)).toBeUndefined();
      expect(judgeConnectorRule(rule({ approverUserId: "userOther2" }), view({ policy: { ...strictPolicy, approvers: "all-askers" } }), listed)).toBeUndefined();
    });
  });
});

describe("a sent connector call that failed (ADR 0072 P1)", () => {
  it("is a definite error only for a JSON-RPC error response from the server; a lost connection, a timeout, an abort or an HTTP status stays unknown", () => {
    const coded = (code: unknown, name = "ProtocolError") => Object.assign(new Error("x"), { code, name });
    expect([coded(-32602), coded(-32603), coded(-32601)].map(serverError)).toEqual([true, true, true]);
    expect([coded(-32000), coded(-32001), coded(503), coded(404), coded("ECONNRESET"), coded(-32603, "AbortError"), new TypeError("fetch failed"), "x"].map(serverError)).toEqual([false, false, false, false, false, false, false, false]);
  });
});

describe("posting a connector card (approval.ts, ADR 0072 P3 defence in depth)", () => {
  /** One turn's paused hook over a fake gate: what it writes, and what the answer message shows. */
  async function pause(args: Record<string, unknown>, options: { intent?: boolean; approvers?: ConnectorPolicy["approvers"] } = {}) {
    const one = tool("ask", options.approvers === undefined ? {} : { approvers: options.approvers, ...(options.approvers === "named_approvers" ? { namedApprovers: ["userAuditor3"] } : {}) });
    const created: unknown[] = [];
    const shown: { msg: string; final?: boolean }[] = [];
    const gate = { tool: () => one, subject: connectorSubject(() => one, 3072), cardIntent: (_run: string, _tool: string, argsSha256: string) => options.intent === false ? undefined : { personalSubject: null, argsSha256 } } as unknown as ConnectorGate;
    const desk = approvalDesk({
      agentId: "acts-agent", hours: 24, connectors: gate, appId: "658dc045-4f78-4f8b-b338-f0c9dcec9177",
      actions: { createPending: (row: unknown) => { created.push(row); return Promise.resolve("0b6c1f0e-1111-4222-8333-944455556666"); } } as unknown as WorkspaceActionStore,
      relay: () => Promise.resolve(), agent: () => ({ approvalPolicy: { mode: "asker", approverUserIds: [] } }) as unknown as TokenAgent, agentName: () => "Acts", presence: () => ({}) as Presence,
      policyEpoch: () => 0, filesEpoch: () => 0, transport: {} as RocketChatTransport, log: () => undefined,
    });
    const sink = { paused: (render: (steps: readonly never[]) => { msg: string; final?: boolean }) => { shown.push(render([])); return Promise.resolve("ok"); } } as unknown as TurnSink;
    const turn = { question: { roomId: "chan-1", threadId: "thread-1", replyId: "reply-1", user: { id: "userAsker1", username: "asker-one" } } } as unknown as Turn;
    const got = await desk.forTurn(turn, () => sink, new Set());
    await got?.approvals.paused([{ toolCallId: "call-1", toolName: "connection_catalog_update", args }], { runId: "run-1", thread: "t", resource: "r" });
    return { created, shown };
  }
  const unprepared = "This action could not be prepared for approval, so nothing ran.";

  it("posts the card for a call whose preflight chose a card, with the hash bound to the turn's agent, room, thread and asker", async () => {
    const { created, shown } = await pause({ term: "alpha" });
    expect(created).toEqual([expect.objectContaining({ subjectKind: "connector-tool", argsSha256: connectorArgsSha256(tool("ask"), { term: "alpha" }, ctx), subjectKey: connectorSubjectKey(tool("ask")) })]);
    expect(shown[0]?.msg).toMatch(/^Run `update` on catalog/);
  });

  it("posts nothing and closes the answer for a call no preflight chose a card for, one carrying a registered credential, or one nobody may approve", async () => {
    const secret = "synthetic-registered-value-0123456789";
    registerDerived("connector-subject-test", secret);
    try {
      for (const [args, options] of [[{ term: "alpha" }, { intent: false }], [{ term: secret }, {}], [{ term: "alpha" }, { approvers: "nobody" as const }]] as const) {
        const { created, shown } = await pause(args, options);
        expect(created).toEqual([]);
        expect(shown).toEqual([expect.objectContaining({ msg: unprepared, final: true })]);
        expect(JSON.stringify(shown)).not.toContain(secret);
      }
    } finally { releaseDerived("connector-subject-test", secret); }
  });
});
