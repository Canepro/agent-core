import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { afterEach, describe, expect, it } from "vitest";
import { createAgent } from "../agent.ts";
import { answer } from "../run.ts";
import { loadTeam, teamsDir } from "../team.ts";
import { scriptedModel } from "../test/fake-model.ts";
import type { WorkspaceParts } from "./call.ts";
import type { WorkspaceActionStore } from "./store.ts";
import { threadFiles } from "./thread-files.ts";
import { agentFiles } from "./workspace.ts";

// How a room file is named to a person (ADR 0070): the model keeps the `../_room` address it calls tools with, and is
// told how a person reads it, in its instructions and beside each change that landed in the room's folder. The file
// tools are Mastra's own on a temporary folder, through the engine's real hooks and result processor; the action rows
// they write are kept in memory. All text is synthetic.

const folders: string[] = [];
afterEach(() => { for (const one of folders.splice(0)) rmSync(one, { recursive: true, force: true }); });
const folder = (): string => { const one = mkdtempSync(join(tmpdir(), "room-wording-")); folders.push(one); return one; };

describe("how a room file is named to a person", () => {
  it("gives a change that landed in the room's folder its wording for people beside the address, and nothing else any", async () => {
    // No card in this run: the policy lets room saves run without asking, and every row is kept in memory.
    const actions = { consumeApproved: () => Promise.resolve({ status: "no-card" }), record: () => Promise.resolve(randomUUID()) } as unknown as WorkspaceActionStore;
    const parts: WorkspaceParts = {
      settings: { root: folder(), expiryHours: 24, maxBytes: 1_000_000, maxInodes: 1_000, retentionDays: 30, maxReadBytes: 1_000_000, previewBytes: 1_000, cardMaxBytes: 3_072 },
      actions, agentId: "files-agent", approvalPolicy: () => ({ mode: "asker", approverUserIds: [], roomSaves: "allow", computer: "off", browser: "off" }),
      reach: () => "room", pulls: () => false, hasConnectors: () => false, log: () => undefined,
    };
    const write = "mastra_workspace_write_file";
    const scripted = scriptedModel([{ toolCalls: [
      { name: write, input: { path: "../_room/release-check.md", content: "Synthetic line." } },
      // A name of only characters a person is not shown is still a file, never the room's folder itself.
      { name: write, input: { path: "../_room/`", content: "Synthetic tick." } },
      { name: write, input: { path: "draft.md", content: "Synthetic draft." } },
      // Refused by the fence: a room address the fence refuses gets no wording, though it names the room's folder.
      { name: write, input: { path: "../_room/a\\b", content: "Synthetic refusal." } },
    ] }, { text: "Done." }]);
    const filed = agentFiles(undefined, parts);
    const agent = createAgent({
      team: loadTeam(teamsDir, "default-seat"), model: scripted.model as unknown as MastraModelConfig, storage: new InMemoryStore(), maxSteps: 3, memoryEnabled: false,
      tools: {}, workspace: filed.workspace, outputProcessors: [filed.stored],
    });
    const deps = { agent, appUrl: "http://app.invalid", secret: "synthetic-shared-value", fetch: () => Promise.resolve(new Response("{}")), maxSteps: 3, deadlineMs: 20_000, flushMs: 0, retryDelaysMs: [], linkHosts: new Set<string>(), log: () => undefined };
    expect(await answer({ ...deps, memoryScope: { thread: "files-t1", resource: "rc-room-r1", runId: "files-t1/rep-1" } },
      { replyId: "rep-1", roomId: "r1", threadId: "t1", question: "Save the files.", user: { id: "u-1", username: "jade" } })).toBeUndefined();

    const results = (scripted.prompts[1] as { role: string; content: { type: string; output?: { value?: unknown } }[] }[])
      .filter((message) => message.role === "tool").flatMap((message) => message.content).map((part) => part.output?.value as Record<string, unknown>);
    expect(results.map((result) => [String(result["result"]).replace(/ \(resolved to .*\)$/, ""), result["tellPeople"], result["approval"]])).toEqual([
      ["Wrote 15 bytes to ../_room/release-check.md", "`release-check.md` in this room's files", "policy"],
      ["Wrote 15 bytes to ../_room/`", "a file whose name cannot be shown in this room's files", "policy"],
      ["Wrote 16 bytes to draft.md", undefined, undefined],
      ["Refused: that path is outside this thread's files and this room's folder.", undefined, undefined],
    ]);
  });

  it("tells the model how to name a room file only when its files reach the room's folder", async () => {
    const root = folder();
    const told = async (reach: "thread" | "room") => (await threadFiles({ thread: join(root, "thread"), room: join(root, "_room") }, reach)).getInstructions();
    expect(await told("room")).toContain("`tellPeople`");
    expect(await told("thread")).not.toContain("`tellPeople`");
  });
});
