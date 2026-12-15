import { execFileSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRun, retireRun } from "./run-dirs.ts";
import { startupSanitize } from "./startup-sanitize.ts";

// What init-sanitize does to a files volume before the engine starts (ADR 0080), on a real temp folder.

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const room = (letter: string) => letter.repeat(32);
const thread = "c".repeat(32);

function volume(): string {
  const files = realpathSync(mkdtempSync(join(tmpdir(), "startup-sanitize-")));
  dirs.push(files);
  mkdirSync(join(files, "_runs"));
  writeFileSync(join(files, "_runs", ".custody"), "1\n", { mode: 0o600 });
  for (const one of [room("a"), room("b")]) {
    mkdirSync(join(files, "agent-1", one, thread), { recursive: true });
    writeFileSync(join(files, "agent-1", one, thread, "setid.sh"), "#!/bin/sh\n");
    chmodSync(join(files, "agent-1", one, thread, "setid.sh"), 0o6755);
    execFileSync("mkfifo", [join(files, "agent-1", one, thread, "pipe")]);
  }
  return files;
}

const left = (files: string, one: string) => [
  lstatSync(join(files, "agent-1", one, thread, "setid.sh")).mode & 0o7777,
  lstatSync(join(files, "agent-1", one, thread, "pipe"), { throwIfNoEntry: false }) !== undefined,
];

it("makes every thread safe, except a room whose run may still have a box, which stays exactly as found", async () => {
  const files = volume();
  await createRun(files, `agent-1/${room("b")}`, "true\n");
  const retired = await createRun(files, `agent-1/${room("a")}`, "true\n");
  expect(await retireRun(retired.dir)).toBe(true);
  expect(await startupSanitize(files, 1000)).toEqual({ rooms: 1, threads: 1, held: 1, removed: 1, fixed: 1, complete: true });
  expect(left(files, room("a"))).toEqual([0o755, false]);
  expect(left(files, room("b"))).toEqual([0o6755, true]);
});

it("touches nothing when a live run's room cannot be read, leaving the refusal to the engine's own fence", async () => {
  const files = volume();
  const run = await createRun(files, `agent-1/${room("a")}`, "true\n");
  chmodSync(join(run.dir, "room"), 0o600);
  writeFileSync(join(run.dir, "room"), "../../etc\n");
  expect(await startupSanitize(files, 1000)).toBe("run-record-invalid");
  expect(left(files, room("a"))).toEqual([0o6755, true]);
  expect(left(files, room("b"))).toEqual([0o6755, true]);
});

it("touches nothing when the runs folder is in a state the startup fence refuses, or a run folder cannot be read", async () => {
  const newer = volume();
  writeFileSync(join(newer, "_runs", ".custody"), "2\n");
  expect(await startupSanitize(newer, 1000)).toBe("run-record-invalid");
  expect(left(newer, room("a"))).toEqual([0o6755, true]);

  const unreadable = volume();
  const run = await createRun(unreadable, `agent-1/${room("a")}`, "true\n");
  chmodSync(run.dir, 0o000);
  try {
    expect(await startupSanitize(unreadable, 1000)).toBe("run-record-invalid");
  } finally {
    chmodSync(run.dir, 0o700);
  }
  expect(left(unreadable, room("b"))).toEqual([0o6755, true]);
});
