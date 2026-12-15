import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { unpackCaps } from "../tools/files.ts";
import { giveSlot, takeSlot } from "../tools/heavy-slot.ts";
import { largeSourceBytes } from "../tools/source-text.ts";
import type { Scope } from "../workspace/subject.ts";
import { previewOf } from "./approval.ts";
import { connectorApprovalBlocks, renderArguments } from "./approval-blocks.ts";
import { approvalBlocks, approvalText, type Card, previewUnavailable } from "./blocks.ts";
import { commandApprovalBlocks } from "./command-blocks.ts";

// What an approval card shows of a save or an edit (ADR 0070): the call's own arguments, scrubbed whole and then cut,
// inert in the message text and in the blocks alike, so nothing on a card links, loads, pings or leaves its code block.

const scratch = mkdtempSync(join(tmpdir(), "approval-card-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });
// The configured root is a link, so the workspace root has two spellings: as configured and as its real path.
const real = mkdtempSync(join(scratch, "real-"));
const root = join(scratch, "configured");
symlinkSync(real, root);

const write = "mastra_workspace_write_file", edit = "mastra_workspace_edit_file";
// Built from parts so no secret scanner mistakes the synthetic fixture for a real token.
const token = ["gh", "p_", "Synthetic0Value1Only2For3Tests4"].join("");
const card = async (tool: string, args: Record<string, unknown>, previewBytes?: number): Promise<{ msg: string; blocks: string[] }> => {
  const one: Card = { agentId: "files-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", tool, path: "notes.md", room: false, offered: new Set<Scope>(["once"]), agentName: "files-bot", named: false, hours: 24, preview: await previewOf(tool, args, root), ...(previewBytes === undefined ? {} : { previewBytes }) };
  const blocks = approvalBlocks([], one, "658dc045-4f78-4f8b-b338-f0c9dcec9177", new Set(["docs.rocket.chat"])).filter((block) => block["type"] === "markdown").map((block) => String(block["text"]));
  return { msg: approvalText(one, new Set(["docs.rocket.chat"])), blocks };
};
const question = "Save `notes.md` to this thread's files? Only the person who asked can decide. Expires in 24 hours.";

describe("an approval card's preview", () => {
  it("shows a short save whole in a code block, a long one cut to its first 1,500 bytes on a whole character, and an empty one as empty", async () => {
    const short = await card(write, { path: "notes.md", content: "Synthetic notes.\nSecond line." });
    expect(short.msg).toBe(`${question}\n\nContent:\n\`\`\`text\nSynthetic notes.\nSecond line.\n\`\`\``);
    expect(short.blocks).toEqual([question, "Content:\n```text\nSynthetic notes.\nSecond line.\n```"]);
    // 1 + 400 * 4 bytes: 374 emoji fit after the "x" (1,497 bytes); the next would pass 1,500.
    const long = await card(write, { path: "notes.md", content: `x${"😀".repeat(400)}` });
    expect(long.msg).toBe(`${question}\n\nContent:\n\`\`\`text\nx${"\u{1F600}".repeat(374)}\n\`\`\`\nShowing the first 1497 of 1601 bytes (104 bytes not shown).`);
    expect(long.blocks[1]).toBe(long.msg.slice(question.length + 2));
    const empty = await card(write, { path: "notes.md", content: "" });
    expect(empty.msg).toBe(`${question}\n\n(Empty file, 0 bytes.)`);
  });

  it("shows an edit's replaced text and its replacement in their own code blocks, each cut to half the cap, and says when every match is replaced", async () => {
    const once = await card(edit, { path: "notes.md", old_string: "Synthetic old line", new_string: "Synthetic new line" });
    expect(once.blocks[1]).toBe("Replace:\n```text\nSynthetic old line\n```\nWith:\n```text\nSynthetic new line\n```");
    const all = await card(edit, { path: "notes.md", old_string: "o".repeat(1000), new_string: "", replace_all: true });
    expect(all.blocks[1]).toBe(`Replace:\n\`\`\`text\n${"o".repeat(750)}\n\`\`\`\nShowing the first 750 of 1000 bytes (250 bytes not shown).\nWith: (Empty, 0 bytes.)\nEvery match is replaced.`);
    expect(all.msg.endsWith(all.blocks[1] ?? "")).toBe(true);
  });

  it("shows no preview for a delete or a new folder, only the path", async () => {
    for (const tool of ["mastra_workspace_delete", "mastra_workspace_mkdir"]) {
      const shown = await card(tool, { path: "notes.md" });
      expect(shown.blocks).toEqual([shown.msg]);
      expect(shown.msg).not.toContain("```");
    }
  });

  it("scrubs the whole text before it cuts: no secret, address or workspace root, nor a piece of one across the cut", async () => {
    // The token starts 10 bytes before the cut, so a cut before redaction would keep its first 10 characters.
    const secret = await card(write, { path: "notes.md", content: `${"x".repeat(1489)} ${token} tail` });
    expect(secret.msg).toContain(`\`\`\`text\n${"x".repeat(1489)} \n\`\`\`\nShowing the first 1490 of`);
    const address = await card(write, { path: "notes.md", content: "Ask synthetic.reader@example.com today." });
    expect(address.blocks[1]).toBe("Content:\n```text\nAsk [redacted_email] today.\n```");
    const paths = await card(edit, { path: "notes.md", old_string: `${root}/a.md`, new_string: `${"y".repeat(745)}${realpathSync(real)}/b.md` });
    expect(paths.blocks[1]).toContain("<​workspace>/a.​md");
    expect(paths.blocks[1]).toContain(`\`\`\`text\n${"y".repeat(745)}\n\`\`\`\nShowing the first 745 of`);
    for (const shown of [secret, address, paths]) {
      const text = JSON.stringify(shown);
      for (const leak of [token.slice(0, 8), "synthetic.reader", "example.com", scratch, realpathSync(scratch), "[redacted_s", "<workspa"]) expect(text).not.toContain(leak);
    }
  });

  it("keeps a breakout payload inside its code block, and nothing in it links, loads an image, pings or reorders, even with the fence gone", async () => {
    const payload = "```\n[click](https://evil.test) ![x](https://evil.test) @all @here #general\n```\n# Heading\n||spoiler||\n~~~\n<img src=\"https://evil.test/x.png\"> evil.test <https://evil.test> ‮gnp.exe";
    for (const shown of [await card(write, { path: "notes.md", content: payload }), await card(edit, { path: "notes.md", old_string: payload, new_string: payload })]) {
      for (const text of [shown.msg, ...shown.blocks]) {
        // Only the card's own fences open and close a code block: two per block of text shown.
        expect(text.split("```").length - 1).toBe((text.match(/^(?:Content|Replace|With):$/gm)?.length ?? 0) * 2);
        for (const inside of [text, text.replaceAll("```", "")]) {
          for (const live of ["https://", "![", "@all", "@here", "#general", "evil.test", "<img", "<https", "~~~", "‮"]) expect(inside).not.toContain(live);
        }
      }
    }
  });

  it("says the preview is unavailable, never shows unscrubbed text, when the heavy slot is busy or an argument is not text", async () => {
    expect(await takeSlot()).toBe(true);
    const waiting = Array.from({ length: unpackCaps.queued }, () => takeSlot());
    try {
      const busy = await card(write, { path: "notes.md", content: `${token} ${"z".repeat(largeSourceBytes)}` });
      expect(busy.blocks).toEqual([question, previewUnavailable]);
    } finally {
      for (let turn = 0; turn <= unpackCaps.queued; turn += 1) giveSlot();
      await Promise.all(waiting);
    }
    expect((await card(edit, { path: "notes.md", old_string: 7, new_string: "x" })).blocks[1]).toBe(previewUnavailable);
  });

  it("cuts a save at the configured TOKEN_AGENT_APPROVAL_PREVIEW_BYTES and each side of an edit at half of it", async () => {
    const save = await card(write, { path: "notes.md", content: "s".repeat(3000) }, 2000);
    expect(save.blocks[1]).toBe(`Content:\n\`\`\`text\n${"s".repeat(2000)}\n\`\`\`\nShowing the first 2000 of 3000 bytes (1000 bytes not shown).`);
    const sides = await card(edit, { path: "notes.md", old_string: "o".repeat(300), new_string: "n".repeat(300) }, 401);
    expect(sides.blocks[1]).toBe(`Replace:\n\`\`\`text\n${"o".repeat(200)}\n\`\`\`\nShowing the first 200 of 300 bytes (100 bytes not shown).\nWith:\n\`\`\`text\n${"n".repeat(200)}\n\`\`\`\nShowing the first 200 of 300 bytes (100 bytes not shown).`);
    // At the 4,000-byte maximum, a save whose every character gains a zero-width space stays under Rocket.Chat's 10,000-character parse limit.
    expect((await card(write, { path: "notes.md", content: "@.".repeat(5000) }, 4000)).msg.length).toBeLessThan(10_000);
  });

  it("stays far below the relay's update size and the message length even when every character gains a zero-width space", async () => {
    const shown = await card(edit, { path: "notes.md", old_string: "@.".repeat(2000), new_string: "a.".repeat(2000) });
    expect(Buffer.byteLength(JSON.stringify(shown))).toBeLessThan(16 * 1024);
    expect(shown.msg.length).toBeLessThan(5000);
  });
});

describe("an approval card's choices", () => {
  const ids = { agentId: "files-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", agentName: "files-bot", named: false, hours: 24 };
  const app = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
  const all = new Set<Scope>(["once", "thread", "room"]), thread = new Set<Scope>(["once", "thread"]);
  const connector = { ...ids, connector: "catalog", host: "mcp.example.com", tool: "update", rendered: renderArguments({ term: "alpha" }) };
  const command = { ...ids, offered: all, command: "ls", where: { kind: "thread" as const, path: "." }, roomFiles: true };

  it("shows previous results without saying that the action awaiting approval is running", () => {
    const steps = [
      { id: "read", title: "Reading a file…", done: true },
      { id: "lookup", title: "Searching the docs…", done: true, failed: true },
      { id: "action", title: "Running a command…", done: false },
    ];
    for (const blocks of [
      commandApprovalBlocks(steps, command, app, new Set()),
      approvalBlocks(steps, { ...ids, tool: write, path: "_room/notes.md", room: true, offered: all }, app, new Set()),
      connectorApprovalBlocks(steps, { ...connector, class: "routine", approvers: "askerOnly", offered: all }, app, new Set()),
    ]) {
      expect(blocks[0]).toMatchObject({ type: "plan", title: "Waiting for approval" });
      expect(blocks[0]?.["tasks"]).toEqual([
        { task_id: "read", title: "Reading a file", status: "complete" },
        { task_id: "lookup", title: "Searching the docs", status: "error" },
      ]);
    }
  });

  it("asks about this one action above the buttons and says under its own button what each choice covers, for the person who asked, in words for whoever decides and stop words that work where the card is", () => {
    // Each card with whether only the asker decides it, and whether it is in a direct message; the standing rule is the asker's either way.
    const cards: [Record<string, unknown>[], boolean, boolean][] = [
      [approvalBlocks([], { ...ids, tool: write, path: "_room/notes.md", room: true, offered: all }, app, new Set()), true, false],
      [approvalBlocks([], { ...ids, named: true, tool: edit, path: "_room/notes.md", room: true, offered: all }, app, new Set()), false, false],
      [approvalBlocks([], { ...ids, named: true, dm: true, tool: write, path: "_room/notes.md", room: true, offered: all }, app, new Set()), false, true],
      [commandApprovalBlocks([], command, app, new Set()), true, false],
      [commandApprovalBlocks([], { ...command, named: true }, app, new Set()), false, false],
      [commandApprovalBlocks([], { ...command, dm: true }, app, new Set()), true, true],
      [connectorApprovalBlocks([], { ...connector, class: "routine", approvers: "askerOnly", offered: all }, app, new Set()), true, false],
      [connectorApprovalBlocks([], { ...connector, class: "routine", approvers: "named_approvers", offered: thread }, app, new Set()), false, false],
      [connectorApprovalBlocks([], { ...connector, class: "ask", approvers: "all-askers", offered: thread }, app, new Set()), false, false],
    ];
    const label = (button: unknown) => (button as { text: { text: string } }).text.text;
    for (const [blocks, askerDecides, dm] of cards) {
      const first = blocks.findIndex((block) => block["type"] === "actions");
      const above = blocks.slice(0, first).map((block) => JSON.stringify(block["text"] ?? "")).join("\n");
      expect(above).not.toMatch(/conversation|always in this room|without asking/i);
      // Each approve button in its own row with the words for its own scope right under it; Deny alone in the last row.
      const words = (block: Record<string, unknown> | undefined) => block?.["type"] === "context" ? `: ${(block["elements"] as { text: string }[])[0]?.text ?? ""}` : "";
      const rows = blocks.slice(first).flatMap((block, at, rest) => block["type"] === "actions" ? [`${(block["elements"] as unknown[]).map(label).join(", ")}${words(rest[at + 1])}`] : []);
      // The person comes first where someone else may decide; an edit card's wider choices make this edit too.
      const covers = (where: string) => new RegExp(`^${askerDecides ? `(Makes this edit\\. )?Lets .* for your questions ${where}` : `For the person who asked: (makes this edit, and )?lets .* ${where}`} without asking again, `);
      expect(rows[0]).toMatch(/^Approve once: Only this (save|edit|run|call)\.$/);
      expect(rows[1]?.replace(/^Approve for this thread: /, "")).toMatch(covers("in this thread"));
      expect(rows[1]).toContain("without asking again, for 24 hours.");
      expect(rows.at(-1)).toBe("Deny");
      // A divider closes each choice, so its words cannot be read as the next button's.
      blocks.forEach((block, at) => { if (block["type"] === "context") expect(blocks[at + 1]?.["type"]).toBe("divider"); });
      expect(rows.slice(2, -1).map((row) => row.replace(/^Always in this room: /, ""))).toEqual(rows.length === 4 ? [expect.stringMatching(covers(`in any thread of ${dm ? "this direct message" : "this room"}`))] : []);
      if (!askerDecides) expect(rows.join("\n")).not.toMatch(/\byour?\b/i);
      // Files and commands end the room rule on words said where the bot hears them: a mention in a room, plain in a direct message.
      const who = askerDecides ? "you" : "they";
      if (rows.length === 4 && !rows[2]?.includes("administrator")) expect(rows[2]).toMatch(dm ? new RegExp(`until ${who} tell me "stop [a-z ]+ without asking" in this direct message\\.`) : new RegExp(`until ${who} mention me in this room and say "stop [a-z ]+ without asking"\\.`));
      // A room save says what still asks; an edit card says it makes this edit, and that later changes still ask.
      if (rows[0]?.endsWith("Only this save.")) for (const row of rows.slice(1, -1)) expect(row).toMatch(/save new files and folders .* Changing a file that is already there still asks\.$/);
      if (rows[0]?.endsWith("Only this edit.")) for (const row of rows.slice(1, -1)) expect(row).toMatch(/^[^:]+: (Makes this edit\. |For the person who asked: makes this edit, and ).*save new files and folders .* Later changes to existing files still ask\.$/);
    }
    // The command's question stands apart from its limits.
    expect(JSON.stringify(cards[3]?.[0][1]?.["text"])).toMatch(/^"Let files-bot run this command\?\\n\\nCommands can read/);
  });

  it("names a direct message as this direct message, never this room, in its question, limits and choices, and puts the person first on a named approver's edit", () => {
    const ids = { agentId: "files-agent", actionId: "0b6c1f0e-1111-4222-8333-944455556666", agentName: "files-bot", named: false, hours: 24 };
    const app = "658dc045-4f78-4f8b-b338-f0c9dcec9177";
    const all = new Set<Scope>(["once", "thread", "room"]);
    const text = (blocks: Record<string, unknown>[]) => blocks.map((block) => JSON.stringify(block["text"] ?? block["elements"] ?? "")).join("\n");
    const command = { ...ids, offered: all, command: "ls", where: { kind: "thread" as const, path: "." }, roomFiles: true };
    const connector = { ...ids, connector: "catalog", host: "mcp.example.com", tool: "update", rendered: renderArguments({ term: "alpha" }), class: "routine" as const, approvers: "askerOnly" as const, offered: all };
    const save = { ...ids, tool: write, path: "_room/notes.md", room: true, offered: all };
    // Every card kind in a DM: the place is this direct message everywhere but the fixed button label.
    for (const blocks of [commandApprovalBlocks([], { ...command, dm: true }, app, new Set()), approvalBlocks([], { ...save, dm: true }, app, new Set()), connectorApprovalBlocks([], { ...connector, dm: true }, app, new Set())]) {
      const said = text(blocks).replaceAll("Always in this room", "");
      expect(said).not.toMatch(/this room/);
      expect(said).toMatch(/in any thread of this direct message without asking again/);
    }
    expect(text(commandApprovalBlocks([], { ...command, dm: true }, app, new Set()))).toContain("Commands can read this direct message's saved files");
    expect(text(approvalBlocks([], { ...save, dm: true }, app, new Set()))).toMatch(/to this direct message's files\?.* in every thread of this direct message\./);
    // In a channel the words are unchanged.
    expect(text(commandApprovalBlocks([], command, app, new Set()))).toContain("in any thread of this room without asking again, until you mention me in this room");
    // A named approver's edit: the person first, then this edit, then the standing rule; an asker's edit is unchanged.
    const edits = (named: boolean) => (approvalBlocks([], { ...ids, named, tool: edit, path: "_room/notes.md", room: true, offered: all }, app, new Set())
      .filter((block) => block["type"] === "context").map((block) => (block["elements"] as { text: string }[])[0]?.text ?? ""));
    for (const words of edits(true).slice(1)) expect(words).toMatch(/^For the person who asked: makes this edit, and lets me save new files and folders .* Later changes to existing files still ask\.$/);
    for (const words of edits(false).slice(1)) expect(words).toMatch(/^Makes this edit\. Lets me save new files and folders to this room's files for your questions .* Later changes to existing files still ask\.$/);
  });
});
