import { execFileSync } from "node:child_process";
import type * as FsPromises from "node:fs/promises";
import { chown, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeLog } from "../log-line.ts";
import { isQuarantined } from "./locks.ts";
import { createRun, fenceRun, retireRun } from "./run-dirs.ts";
import { engineStartupFence } from "./run-fence.ts";
import { RunCustody } from "./run-quarantine.ts";

// One run's directory on the shared files volume (ADR 0080): the fence the engine and a box race on, retiring to a
// tombstone, and the engine's start, which fences every run and pauses each room a box had claimed.

// A run folder whose listing fails with an I/O error, as a shared volume can for a moment; and an entry whose every
// second lstat fails that way, so a check that looked at it once and looks again meets the error the second time.
const failing = vi.hoisted(() => new Set<string>());
const flaky = vi.hoisted(() => new Map<string, number>());
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const eio = () => Promise.reject(Object.assign(new Error("EIO: i/o error"), { code: "EIO" }));
  const readdir = ((path: string, ...rest: unknown[]) => failing.has(path)
    ? eio()
    : (real.readdir as (...args: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof real.readdir;
  const lstat = ((path: string, ...rest: unknown[]) => {
    const seen = flaky.get(path);
    if (seen !== undefined) { flaky.set(path, seen + 1); if (seen % 2 === 1) return eio(); }
    return (real.lstat as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
  }) as typeof real.lstat;
  return { ...real, readdir, lstat };
});

const root = process.getuid?.() === 0;
let base = "";
let files = "";
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "run-dirs-"));
  files = join(base, "files");
  await mkdir(join(files, "_runs"), { recursive: true, mode: 0o700 });
  await writeFile(join(files, "_runs", ".custody"), "1\n", { mode: 0o600 });
});
afterEach(async () => { failing.clear(); flaky.clear(); await rm(base, { recursive: true, force: true }); });
const runs = () => join(files, "_runs");
/** The engine's start: the claimed runs it pauses, and its one startup-fence line. */
async function fenceAtStart() {
  const lines: Record<string, unknown>[] = [];
  const stop = observeLog((fields) => { if (fields["event"] === "startup-fence") lines.push(fields); });
  try { return { claimed: await engineStartupFence(files), line: lines[0] }; } finally { stop(); }
}

describe("one run's fence (Rev 8 res. 2, Rev 9 res. 1 and 3)", () => {
  const made = () => createRun(files, "agent-1/room-1", "ls");
  const started = (dir: string) => join(dir, "claim", "started");

  it("fences by who made started, retires the ticket every time, and keeps the tombstone", async () => {
    const empty = await made();
    expect(await fenceRun(empty.dir)).toBe("fenced");
    expect(await readFile(started(empty.dir), "utf8")).toBe("fence\n");
    expect((await stat(started(empty.dir))).mode & 0o777).toBe(0o400);
    expect(await fenceRun(empty.dir)).toBe("fenced");

    const boxed = await made();
    await writeFile(started(boxed.dir), "", { mode: 0o600 });
    expect(await fenceRun(boxed.dir)).toBe("claimed");

    const emptyEngine = await made();
    await writeFile(started(emptyEngine.dir), "", { mode: 0o400 });
    expect(await fenceRun(emptyEngine.dir)).toBe("fenced");

    for (const { dir } of [empty, boxed, emptyEngine]) expect(await readdir(join(dir, "claim"))).toEqual(["started"]);
    await retireRun(empty.dir);
    expect(await readdir(empty.dir, { recursive: true })).toEqual(["claim", "claim/started"]);
  });

  it("calls a link at claim or at started claimed and follows neither", async () => {
    const target = join(base, "target");
    await mkdir(target);
    await writeFile(join(target, "ticket"), "keep");
    const linkedClaim = await made();
    await rm(join(linkedClaim.dir, "claim"), { recursive: true });
    await symlink(target, join(linkedClaim.dir, "claim"));
    expect(await fenceRun(linkedClaim.dir)).toBe("claimed");

    const linkedStarted = await made();
    await symlink(join(target, "started"), started(linkedStarted.dir));
    expect(await fenceRun(linkedStarted.dir)).toBe("claimed");
    expect(await readdir(target)).toEqual(["ticket"]);
  });

  it("fences each run at startup and counts what is not the engine's as foreign", async () => {
    const fenced = await made();
    const claimed = await made();
    await writeFile(started(claimed.dir), "", { mode: 0o600 });
    await mkdir(join(runs(), ".x"));
    await writeFile(join(runs(), "not-a-run"), "");
    const notDir = await made();
    await rm(join(notDir.dir, "claim"), { recursive: true });
    await writeFile(join(notDir.dir, "claim"), "");
    expect(await fenceAtStart()).toMatchObject({ claimed: [{ runId: claimed.runId, room: "agent-1/room-1" }], line: { fenced: 1, claimed: 1, foreign: 3, format: 1 } });
    expect(await readdir(fenced.dir, { recursive: true })).toEqual(["claim", "claim/started"]);
  });

  /** Every entry under a run, with its inode, owner, kind and content: what "left exactly as found" compares. */
  const snapshot = async (dir: string) => Promise.all((await readdir(dir, { recursive: true })).sort().map(async (name) => {
    const info = await lstat(join(dir, name));
    return [name, info.ino, info.uid, info.mode, info.isFile() ? await readFile(join(dir, name), "utf8") : ""];
  }));
  /** Seeds one surprise per run, then the engine's start and a retire must count each foreign and change nothing. */
  async function foreignLeftAlone(surprises: ((dir: string) => Promise<void>)[]) {
    const seeded: { dir: string; before: unknown }[] = [];
    for (const surprise of surprises) {
      const run = await made();
      await writeFile(started(run.dir), "", { mode: 0o600 });
      await surprise(run.dir);
      seeded.push({ dir: run.dir, before: await snapshot(run.dir) });
    }
    expect(await fenceAtStart()).toMatchObject({ claimed: [], line: { fenced: 0, claimed: 0, foreign: surprises.length } });
    for (const { dir, before } of seeded) {
      expect([await retireRun(dir), await snapshot(dir)]).toEqual([false, before]);
    }
  }

  // Regression: a surprise below a run made the start fail (`run-record-invalid`) or let the retire remove a tree that
  // was not the engine's (Rev 10 res. 4 item 4).
  it("counts a run whose room, out, cmd.sh or started is of the wrong kind as foreign, and leaves it exactly as found", async () => {
    const swap = (name: string, make: (path: string) => Promise<unknown>) => async (dir: string) => {
      await rm(join(dir, name), { recursive: true });
      await make(join(dir, name));
    };
    await foreignLeftAlone([
      swap("room", (path) => mkdir(path)),
      swap("out", (path) => writeFile(path, "")),
      swap("cmd.sh", (path) => mkdir(path)),
      swap("claim/started", (path) => mkdir(path)),
      async (dir) => { await writeFile(join(dir, "extra"), ""); },
      // Inside out/, the box's writable folder: a nested folder, a pipe, a name the engine never made.
      swap("out/stdout", (path) => mkdir(path)),
      async (dir) => { execFileSync("mkfifo", [join(dir, "out", "pipe")]); },
    ]);
  });

  it.skipIf(!root)("counts a run whose room, out or started is another user's as foreign, and leaves it exactly as found", async () => {
    await foreignLeftAlone(["room", "out", "out/stdout", "claim/started"].map((name) => (dir: string) => chown(join(dir, name), 65534, 65534)));
  });

  it.skipIf(!root)("a run directory or claim of another user is foreign and not touched", async () => {
    const run = await made();
    await chown(join(run.dir, "claim"), 65534, 65534);
    expect(await fenceRun(run.dir)).toBe("foreign");
    expect(await readdir(join(run.dir, "claim"))).toEqual(["ticket"]);
    await chown(run.dir, 65534, 65534);
    expect(await fenceAtStart()).toMatchObject({ claimed: [], line: { fenced: 0, claimed: 0, foreign: 1 } });
  });

  // Regression: an I/O error while listing a run counted it foreign, so the start left its room open (Rev 8 res. 2).
  // Regression: the second lstat of `claim` or `out`, after the run's listing had checked them once, read any error
  // as "not there": a claimed run turned foreign and its room stayed open, or out/ went unchecked and was removed.
  it("calls a run claimed, never foreign, when a second look at claim or out fails with an I/O error, and keeps the run", async () => {
    for (const entry of ["claim", "out"]) {
      const run = await made();
      await writeFile(started(run.dir), "", { mode: 0o600 });
      // For out/, a pipe in it is a surprise the out/ check would find; with that check failing, nothing may remove it.
      if (entry === "out") execFileSync("mkfifo", [join(run.dir, "out", "pipe")]);
      flaky.set(join(run.dir, entry), 0);
      expect(await fenceRun(run.dir), entry).toBe("claimed");
      expect(await retireRun(run.dir), entry).toBe(false);
      expect(await fenceAtStart(), entry).toMatchObject({ claimed: [{ runId: run.runId, room: "agent-1/room-1" }], line: { claimed: 1, foreign: 0 } });
      flaky.clear();
      expect([(await readdir(run.dir)).sort(), (await readdir(join(run.dir, "out"))).includes("pipe")], entry).toEqual([["claim", "cmd.sh", "out", "room"], entry === "out"]);
      await rm(run.dir, { recursive: true, force: true });
    }
  });

  it("calls a run claimed, never foreign, when listing it fails with an I/O error, still retires its ticket, and keeps the rest", async () => {
    const run = await made();
    await writeFile(started(run.dir), "", { mode: 0o600 });
    failing.add(run.dir);
    expect(await fenceRun(run.dir)).toBe("claimed");
    expect(await retireRun(run.dir)).toBe(false);
    expect(await fenceAtStart()).toMatchObject({ claimed: [{ runId: run.runId, room: "agent-1/room-1" }], line: { fenced: 0, claimed: 1, foreign: 0 } });
    failing.clear();
    expect([(await readdir(run.dir)).sort(), await readdir(join(run.dir, "claim"))]).toEqual([["claim", "cmd.sh", "out", "room"], ["started"]]);
  });
});

describe("the engine's start in pvc mode (Rev 8 res. 3, Rev 9 res. 1)", () => {
  // Regression: an engine restarted while a box still ran would clean and serve a room that box could still write.
  it("pauses each room whose run a box claimed until it settles, retires every other run, and refuses a record not its own", async () => {
    const room = "agent-1/room-1";
    const thread = join(files, room, "a".repeat(32));
    await mkdir(thread, { recursive: true });
    await symlink(base, join(thread, "escape"));
    const claimed = await createRun(files, room, "ls");
    await writeFile(join(claimed.dir, "claim", "started"), "", { mode: 0o600 });
    const fenced = await createRun(files, room, "ls");
    const unsent = await createRun(files, room, "ls");
    await rm(join(unsent.dir, "room"));

    const settled = { state: "pending" as "pending" | "stopped" };
    const logs: Record<string, unknown>[] = [];
    const custody = new RunCustody({ settle: () => Promise.resolve({ state: settled.state, unconfirmed: 0 }) }, { maxBytes: 1 << 20, maxInodes: 10_000 }, (line) => { logs.push(line); });
    custody.resume(files, await engineStartupFence(files));
    const left = async (dir: string) => (await readdir(dir, { recursive: true })).sort();
    expect([isQuarantined(join(files, room)), await left(fenced.dir), await left(unsent.dir), (await left(claimed.dir)).length]).toEqual([true, ["claim", "claim/started"], ["claim", "claim/started"], 7]);
    expect(await custody.reconcile()).toBe(1);
    expect((await lstat(join(thread, "escape"))).isSymbolicLink()).toBe(true);
    settled.state = "stopped";
    expect(await custody.reconcile()).toBe(0);
    expect([isQuarantined(join(files, room)), await left(claimed.dir), await lstat(join(thread, "escape")).catch(() => "removed")]).toEqual([false, ["claim", "claim/started"], "removed"]);
    expect(logs.map((line) => line["event"])).toEqual(["workspace-command-sanitized", "workspace-command-reconciled"]);
    // The next start: the retired run's tombstone still shows the box's claim, but with no record it pauses nothing.
    expect(await engineStartupFence(files)).toEqual([]);

    const forged = await createRun(files, room, "ls");
    await writeFile(join(forged.dir, "claim", "started"), "", { mode: 0o600 });
    await rm(join(forged.dir, "room"));
    await writeFile(join(forged.dir, "room"), "../elsewhere\n", { mode: 0o400 });
    await expect(engineStartupFence(files)).rejects.toMatchObject({ reason: "run-record-invalid", runId: forged.runId });
  });
});
