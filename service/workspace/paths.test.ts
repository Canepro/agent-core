import { execFileSync } from "node:child_process";
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyWorkspacePath, folderUse, hostRead, hostReadPrefix, postableBytes } from "./paths.ts";
import { threadFiles } from "./thread-files.ts";

// The path fence's `_room` reservation, the host's own reads of files a command box may have written, and how a
// room's use is counted (ADR 0071), on a real temp folder. All names are synthetic.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fresh = (): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "workspace-paths-"))); dirs.push(dir); return dir; };

describe("workspace paths", () => {
  it("refuses `_room` and anything under it as a thread's own path, since a box mounts the room's files there", async () => {
    const root = fresh(), thread = join(root, "thread"), room = join(root, "_room");
    for (const dir of [thread, room]) mkdirSync(dir);
    for (const path of ["_room", "_room/notes.md", "./_room/x"]) expect(await classifyWorkspacePath(path, thread, room)).toEqual({ scope: "refused" });
    expect(await classifyWorkspacePath("notes/_room", thread, room)).toEqual({ scope: "thread", relativePath: "notes/_room" });
  });

  it("reads only a regular file on the host: a link or a pipe in its place is refused, never followed or waited on", async () => {
    const dir = fresh();
    writeFileSync(join(dir, "plain.txt"), "plain");
    symlinkSync(join(dir, "plain.txt"), join(dir, "link.txt"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    expect([await hostRead(join(dir, "plain.txt"), [dir]), await hostRead(join(dir, "plain.txt"), [dir], 3)]).toEqual([{ kind: "file", bytes: Buffer.from("plain") }, { kind: "too-large" }]);
    expect([await hostRead(join(dir, "link.txt"), [dir]), await hostRead(join(dir, "pipe"), [dir]), await hostRead(join(dir, "gone"), [dir]), await hostRead(dir, [dir])])
      .toEqual([{ kind: "refused" }, { kind: "refused" }, { kind: "missing" }, { kind: "directory" }]);
    // A box's output on the shared volume: at most the cap, and whether there was more; a link or a pipe is refused.
    expect([await hostReadPrefix(join(dir, "plain.txt"), [dir], 3), await hostReadPrefix(join(dir, "plain.txt"), [dir], 5)])
      .toEqual([{ kind: "file", bytes: Buffer.from("pla"), oversize: true }, { kind: "file", bytes: Buffer.from("plain"), oversize: false }]);
    expect([await hostReadPrefix(join(dir, "link.txt"), [dir], 5), await hostReadPrefix(join(dir, "pipe"), [dir], 5)]).toEqual([{ kind: "refused" }, { kind: "refused" }]);
  });

  // A box that still writes while the engine reads (the engine stopped waiting for it, its runner died, or a command
  // runs beside a read in the same step) swaps a parent folder for a link. Whenever the swap lands, before or after the
  // path check, the file the kernel opened is outside the thread, and the read refuses it.
  const swapped = () => {
    const root = fresh(), thread = join(root, "thread"), room = join(root, "_room"), other = join(root, "other-thread");
    for (const dir of [join(thread, "d"), room, other]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(thread, "d", "report.html"), "own page");
    writeFileSync(join(other, "report.html"), "another thread's page");
    const swap = () => { renameSync(join(thread, "d"), join(thread, "d-was")); symlinkSync(other, join(thread, "d")); };
    return { thread, room, swap };
  };

  it.each(["write", "delete", "list", "stat", "mkdir", "read"] as const)("keeps a thread %s in its own scope after a late box write", async (op) => {
    const { thread, room } = swapped();
    const files = await threadFiles({ thread, room }, "room");
    const path = "d/report.html";
    writeFileSync(join(room, "report.html"), "shared");
    expect((await classifyWorkspacePath(path, thread, room)).scope).toBe("thread");
    // After an abort the room lock can be free before the box stops. Both roots are in reach, but
    // the call was checked for the thread only. The late writer replaces its parent before use.
    renameSync(join(thread, "d"), join(thread, "old"));
    symlinkSync(room, join(thread, "d"));
    const calls = {
      write: () => files.writeFile(path, "changed"), delete: () => files.deleteFile(path),
      list: () => files.readdir("d"), stat: () => files.stat(path),
      mkdir: () => files.mkdir("d/new"), read: () => files.readFile(path),
    };
    await expect(calls[op]()).rejects.toThrow();
    expect(readFileSync(join(room, "report.html"), "utf8")).toBe("shared");
  });

  it("writes only as a write's options allow: an edit never creates its file, and overwrite off never replaces one", async () => {
    // Catches an edit whose file was missing at its first open and that then created one, or cut one another writer
    // had just made, with no stale check; and an edit that opened an existing file past overwrite off.
    const thread = join(fresh(), "thread");
    const files = await threadFiles({ thread, room: join(thread, "..", "_room") }, "thread");
    const text = (name: string) => existsSync(join(thread, name)) ? readFileSync(join(thread, name), "utf8") : "missing";
    const outcome = (name: string, content: string, options: { overwrite: boolean; expectedMtime?: Date }) =>
      files.writeFile(name, content, options).then(() => "written", (error: unknown) => (error as Error).name);
    writeFileSync(join(thread, "kept.md"), "one");
    writeFileSync(join(thread, "gone.md"), "read");
    const kept = statSync(join(thread, "kept.md")).mtime, gone = statSync(join(thread, "gone.md")).mtime;
    rmSync(join(thread, "gone.md"));
    expect([
      await outcome("kept.md", "x", { overwrite: false }), await outcome("kept.md", "x", { overwrite: false, expectedMtime: kept }),
      await outcome("kept.md", "x", { overwrite: true, expectedMtime: new Date(0) }),
      await outcome("gone.md", "x", { overwrite: true, expectedMtime: gone }), await outcome("gone.md", "x", { overwrite: false, expectedMtime: gone }),
    ]).toEqual(["FileExistsError", "FileExistsError", "StaleFileError", "StaleFileError", "StaleFileError"]);
    expect([text("kept.md"), text("gone.md")]).toEqual(["one", "missing"]);
    await expect(files.writeFile("gone.md", "x", { overwrite: true, expectedMtime: gone })).rejects.toThrow("File was deleted since it was read: gone.md");
    // A second writer puts a new file where the edit's file was missing: the edit still refuses and leaves it.
    writeFileSync(join(thread, "gone.md"), "second writer");
    utimesSync(join(thread, "gone.md"), new Date(1_000), new Date(1_000));
    expect(await outcome("gone.md", "x", { overwrite: true, expectedMtime: gone })).toBe("StaleFileError");
    expect(text("gone.md")).toBe("second writer");
    // What may write: an edit of the unchanged file, a plain write over it, and a new file either way.
    expect([
      await outcome("kept.md", "two", { overwrite: true, expectedMtime: kept }), await outcome("kept.md", "three", { overwrite: true }),
      await outcome("new.md", "four", { overwrite: false }), await outcome("other.md", "five", { overwrite: true }),
    ]).toEqual(["written", "written", "written", "written"]);
    expect([text("kept.md"), text("new.md"), text("other.md")]).toEqual(["three", "four", "five"]);
  });

  it("posts only a file inside the target's folder: a parent folder swapped for a link after the path check posts nothing", async () => {
    // Catches containment checked on a path rather than on the opened file: a one-flip swap after the check sent another thread's file.
    const { thread, room, swap } = swapped();
    const target = await classifyWorkspacePath("d/report.html", thread, room);
    if (target.scope === "refused") throw new Error("the own file was refused");
    expect(await postableBytes(target, { thread, room }, 1024)).toEqual(Buffer.from("own page"));
    swap();
    expect(await postableBytes(target, { thread, room }, 1024)).toBeUndefined();
  });

  it("a model's read of a thread file refuses one a parent folder swapped after the path check leads outside the thread", async () => {
    // Catches a model-facing read (read and search tools) that took the file wherever the path led by the time it opened.
    const { thread, room, swap } = swapped();
    const files = await threadFiles({ thread, room }, "thread");
    expect(await files.readFile("d/report.html", { encoding: "utf-8" })).toBe("own page");
    // The swap lands just after Mastra's own path check passes, before the read opens the file.
    const check = files.resolveAbsolutePath.bind(files);
    vi.spyOn(files, "resolveAbsolutePath").mockImplementationOnce((path) => { const checked = check(path); swap(); return checked; });
    await expect(files.readFile("d/report.html", { encoding: "utf-8" })).rejects.toThrow();
  });

  it("a model's read answers missing or folder from its one checked open: a file a box puts there afterwards is never read", async () => {
    // Catches a second read through Mastra's own open after hostRead said missing or folder: it read, unchecked and
    // unscrubbed, what a box put at that path once the check had passed.
    const { thread, room } = swapped();
    const files = await threadFiles({ thread, room }, "thread");
    mkdirSync(join(thread, "folder"));
    // Mastra's own read starts by making sure its folder is ready; the box writes in that gap.
    const late = vi.spyOn(files as unknown as { ensureReady: () => Promise<void> }, "ensureReady");
    late.mockImplementationOnce(() => { writeFileSync(join(thread, "notes.md"), "written after the check"); return Promise.resolve(); });
    await expect(files.readFile("notes.md", { encoding: "utf-8" })).rejects.toMatchObject({ name: "FileNotFoundError" });
    late.mockImplementationOnce(() => { rmSync(join(thread, "folder"), { recursive: true }); writeFileSync(join(thread, "folder"), "written after the check"); return Promise.resolve(); });
    await expect(files.readFile("folder", { encoding: "utf-8" })).rejects.toMatchObject({ name: "IsDirectoryError" });
  });

  it("a model's read refuses a path the fence found outside, never handing it to Mastra's own read: a link flipped back in between is not read", async () => {
    // Catches the outside-the-fence path going to Mastra's read, which resolves the path again: a box flipping the
    // link back in that gap got an in-fence file read with no descriptor check and no scrub.
    const { thread, room, swap } = swapped();
    const files = await threadFiles({ thread, room }, "thread");
    swap();
    const late = vi.spyOn(files as unknown as { ensureReady: () => Promise<void> }, "ensureReady");
    late.mockImplementationOnce(() => { rmSync(join(thread, "d")); renameSync(join(thread, "d-was"), join(thread, "d")); return Promise.resolve(); });
    await expect(files.readFile("d/report.html", { encoding: "utf-8" })).rejects.toMatchObject({ name: "PermissionError" });
  });

  it("counts a sparse file by its length, a written one by at least the block it takes, and every entry as one inode", async () => {
    const dir = fresh();
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "small.txt"), "x");
    const handle = openSync(join(dir, "sparse.bin"), "w");
    ftruncateSync(handle, 1_000_000);
    closeSync(handle);
    const use = await folderUse(dir);
    // The folder, its sub-folder and two files; the one-byte file counts a whole 512-byte block or more.
    expect([use.inodes, use.bytes >= 1_000_000 + 512, use.bytes < 2_000_000]).toEqual([4, true, true]);
  });
});
