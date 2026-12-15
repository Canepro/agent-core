import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { sanitizeThread } from "./sanitize.ts";

// What a command box can leave in a thread's folder (ADR 0071 P3-8), made safe after the run, on a real temp folder.

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const fresh = (): string => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "workspace-sanitize-"))); dirs.push(dir); return dir; };

it("gives the owner its folders and files back, strips set-id bits, and removes pipes, sockets and links that lead out or nowhere", async () => {
  const outside = fresh(), thread = join(fresh(), "thread");
  mkdirSync(join(thread, "locked", "deep"), { recursive: true });
  writeFileSync(join(thread, "locked", "deep", "kept.txt"), "kept");
  writeFileSync(join(thread, "setid.sh"), "#!/bin/sh\n");
  chmodSync(join(thread, "setid.sh"), 0o6755);
  chmodSync(join(thread, "locked"), 0o000);
  execFileSync("mkfifo", [join(thread, "pipe")]);
  const server = createServer();
  await new Promise<void>((resolve) => { server.listen(join(thread, "sock"), resolve); });
  symlinkSync(outside, join(thread, "out"));
  symlinkSync("nowhere", join(thread, "dangling"));
  symlinkSync("setid.sh", join(thread, "in"));
  const result = await sanitizeThread(thread, 100);
  server.close();
  expect([lstatSync(join(thread, "locked")).mode & 0o777, lstatSync(join(thread, "setid.sh")).mode & 0o7777, existsSync(join(thread, "locked", "deep", "kept.txt"))]).toEqual([0o700, 0o755, true]);
  expect(["pipe", "sock", "out", "dangling", "in"].map((name) => lstatSync(join(thread, name), { throwIfNoEntry: false }) !== undefined)).toEqual([false, false, false, false, true]);
  expect(result).toEqual({ removed: 4, fixed: 2, complete: true });
});

it("stops after its entry limit and says it did not finish, while still repairing locked directories past the cap", async () => {
  const thread = fresh();
  for (const name of ["a", "b", "c"]) writeFileSync(join(thread, name), name);
  mkdirSync(join(thread, "z-locked", "deep"), { recursive: true });
  writeFileSync(join(thread, "z-locked", "deep", "note.txt"), "kept");
  chmodSync(join(thread, "z-locked", "deep"), 0o000);
  chmodSync(join(thread, "z-locked"), 0o000);
  const res = await sanitizeThread(thread, 2);
  expect(res.complete).toBe(false);
  expect(res.fixed).toBeGreaterThanOrEqual(2);
  expect([lstatSync(join(thread, "z-locked")).mode & 0o777, lstatSync(join(thread, "z-locked", "deep")).mode & 0o777, existsSync(join(thread, "z-locked", "deep", "note.txt"))]).toEqual([0o700, 0o700, true]);
});
