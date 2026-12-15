import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, chown, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyCustody } from "./run-fence.ts";

// Custody of `<files>/_runs` (ADR 0080, Rev 16 res. 1 and 2): one classifier, three callers run as the real tool, the
// re-entry contract of an interrupted recovery and the `--op` lock.

const tool = fileURLToPath(new URL("./run-fence.ts", import.meta.url));
const root = process.getuid?.() === 0;
const podUid = "0f8fad5b-d9cb-469f-a165-70867728950e";
const runId = "0123456789abcdef0123456789abcdef";
let base = "";
let files = "";
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "run-fence-"));
  files = join(base, "files");
  await mkdir(files);
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

// Rounded up, so an id is never older than asked when the tool reads it; the spawn adds well under a second.
const opId = (ageSeconds = 0) => `op-${String(Math.ceil(Date.now() / 1000) - ageSeconds)}-${randomBytes(16).toString("hex").replace(/[^a-z2-7]/g, "a").slice(0, 26).padEnd(26, "a")}`;

/** Runs the tool; its one output line without its time, and its exit code. */
async function cli(args: string[], env: Record<string, string> = { AGENT_CORE_POD_UID: podUid }) {
  const done = await promisify(execFile)(process.execPath, [tool, ...args], { env: { PATH: process.env["PATH"] ?? "", ...env } })
    .then(({ stdout }) => ({ code: 0, stdout }), (error: unknown) => { const failed = error as { code?: number; stdout?: string }; return { code: failed.code ?? -1, stdout: failed.stdout ?? "" }; });
  const lines = done.stdout.trim().split("\n").map((text) => Object.fromEntries(Object.entries(JSON.parse(text) as Record<string, unknown>).filter(([key]) => key !== "at")));
  expect(lines).toHaveLength(1);
  return { code: done.code, line: lines[0] };
}
const recover = (op = opId()) => cli(["--custody-recover", files, "--op", op]);
const clear = (op = opId()) => cli(["--clear-partial-marker", files, "--op", op]);
const startup = () => cli(["--startup", files]);

/** Every path under `dir` with its type and, for small files, its content; a kept tree's stamp is shown as <UTC>. */
async function listing(dir = files): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const info = await lstat(join(dir, name));
    const shown = name.replace(/\d{8}T\d{6}Z/, "<UTC>");
    out[shown] = info.isSymbolicLink() ? `link:${await readlink(join(dir, name))}` : info.isDirectory() ? "dir" : info.isFile() ? (await readFile(join(dir, name), "latin1")).slice(0, 20) : "other";
  }
  return out;
}
const inodes = async (dir: string) => Promise.all((await readdir(dir, { recursive: true })).sort().map(async (name) => [name, (await lstat(join(dir, name))).ino]));

const runs = () => join(files, "_runs");
const seedRuns = async (marker?: string, ...beside: string[]) => {
  await mkdir(runs(), { mode: 0o700 });
  if (marker !== undefined) await writeFile(join(runs(), ".custody"), marker, { mode: 0o600 });
  for (const name of beside) await mkdir(join(runs(), name));
};
const seedKept = async () => {
  await mkdir(join(files, "_runs.unknown-20261210T101500Z", runId), { recursive: true });
  await writeFile(join(files, "_runs.unknown-20261210T101500Z", runId, "room"), "agent-1/room-1\n");
};
const healthy = { "_runs": "dir", "_runs/.custody": "1\n" };

describe("the custody classifier, one row per order line (Rev 16 res. 1 item 2)", () => {
  it.each<[string, () => Promise<unknown>, string]>([
    ["1: _runs absent", () => Promise.resolve(), "absent"],
    ["2: _runs a link to a directory", async () => { await mkdir(join(base, "elsewhere")); await symlink(join(base, "elsewhere"), runs()); }, "runs-not-dir"],
    ["2: _runs a regular file", () => writeFile(runs(), "x"), "runs-not-dir"],
    ["4: empty, no marker", () => seedRuns(), "empty-unmarked"],
    ["5: entries, no marker", () => seedRuns(undefined, runId), "unknown"],
    ["5: a dot-named entry, no marker", () => seedRuns(undefined, ".x"), "unknown"],
    ["6: marker a link to a regular 1\\n", async () => { await seedRuns(); await writeFile(join(base, "one"), "1\n"); await symlink(join(base, "one"), join(runs(), ".custody")); }, "unknown"],
    ["6: marker a FIFO", async () => { await seedRuns(); await promisify(execFile)("mkfifo", [join(runs(), ".custody")]); }, "unknown"],
    ["6: marker a directory", async () => { await seedRuns(); await mkdir(join(runs(), ".custody")); }, "unknown"],
    ["6: marker 17 bytes", () => seedRuns("1".repeat(16) + "\n"), "unknown"],
    ["7: exactly 1\\n", () => seedRuns("1\n"), "healthy"],
    ["7: 1\\n with a run directory beside it", () => seedRuns("1\n", runId), "healthy"],
    ["8: 2\\n", () => seedRuns("2\n"), "newer"],
    ["8: 999999999\\n", () => seedRuns("999999999\n"), "newer"],
    ["8: 2\\n beside a run directory is still newer", () => seedRuns("2\n", runId), "newer"],
    ["9: empty marker alone", () => seedRuns(""), "partial"],
    ["9: the byte 1 alone", () => seedRuns("1"), "partial"],
    ["10: empty marker beside an entry", () => seedRuns("", runId), "unknown"],
    ["10: the byte 1 beside a dot-named entry", () => seedRuns("1", ".x"), "unknown"],
    ...["1 \n", "01\n", "+2\n", "2.0\n", "1\r\n", "\ufeff1\n", "1\n\n", "1000000000\n"].map((text): [string, () => Promise<unknown>, string] => [`10: ${JSON.stringify(text)}`, () => seedRuns(text), "unknown"]),
  ])("%s", async (_name, seed, state) => {
    await seed();
    expect(await classifyCustody(files)).toBe(state);
  });

  it.skipIf(!root)("3: a _runs of another user is runs-dir-foreign, and a marker of another user is unknown", async () => {
    await seedRuns("1\n");
    await chown(join(runs(), ".custody"), 65534, 65534);
    expect(await classifyCustody(files)).toBe("unknown");
    await chown(runs(), 65534, 65534);
    expect(await classifyCustody(files)).toBe("runs-dir-foreign");
  });
});

// One row per cell of Rev 16 res. 1 item 3. Each cell asserts exit, the one fixed line and the tree after.
type Cell = [number, Record<string, unknown>, Record<string, string> | "unchanged"];
const refused = (event: string, reason: string, code = 1): Cell => [code, { event, outcome: "refused", reason }, "unchanged"];
const states: [string, () => Promise<unknown>, { startup: Cell; recover: Cell; clear: Cell }][] = [
  ["absent", () => Promise.resolve(), {
    startup: [0, { event: "startup-fence", fenced: 0, claimed: 0, foreign: 0, format: 1 }, healthy],
    recover: refused("custody-recover", "custody-nothing-to-recover"),
    clear: refused("custody-recover", "custody-not-partial"),
  }],
  ["absent with a kept tree", seedKept, {
    startup: [0, { event: "startup-fence", fenced: 0, claimed: 0, foreign: 0, format: 1 }, { ...healthy, "_runs.unknown-<UTC>": "dir", [`_runs.unknown-<UTC>/${runId}`]: "dir", [`_runs.unknown-<UTC>/${runId}/room`]: "agent-1/room-1\n" }],
    recover: [0, { event: "custody-recover", outcome: "recovered", renamedDirs: 0 }, { ...healthy, "_runs.unknown-<UTC>": "dir", [`_runs.unknown-<UTC>/${runId}`]: "dir", [`_runs.unknown-<UTC>/${runId}/room`]: "agent-1/room-1\n" }],
    clear: refused("custody-recover", "custody-not-partial"),
  }],
  ["runs-not-dir (a link)", async () => { await mkdir(join(base, "elsewhere")); await symlink(join(base, "elsewhere"), runs()); }, {
    startup: refused("startup-fence", "custody-format-unknown"),
    recover: refused("custody-recover", "custody-format-unknown"),
    clear: refused("custody-recover", "custody-not-partial"),
  }],
  ["empty-unmarked", () => seedRuns(), {
    startup: [0, { event: "startup-fence", fenced: 0, claimed: 0, foreign: 0, format: 1 }, healthy],
    recover: [0, { event: "custody-recover", outcome: "recovered", renamedDirs: 0 }, healthy],
    clear: refused("custody-recover", "custody-not-partial"),
  }],
  ["unknown", () => seedRuns(undefined, runId, ".x"), {
    startup: refused("startup-fence", "custody-format-unknown"),
    recover: [0, { event: "custody-recover", outcome: "recovered", renamedDirs: 2 }, { ...healthy, "_runs.unknown-<UTC>": "dir", "_runs.unknown-<UTC>/.x": "dir", [`_runs.unknown-<UTC>/${runId}`]: "dir" }],
    clear: refused("custody-recover", "custody-not-partial"),
  }],
  ["healthy", () => seedRuns("1\n"), {
    startup: [0, { event: "startup-fence", fenced: 0, claimed: 0, foreign: 0, format: 1 }, "unchanged"],
    recover: refused("custody-recover", "custody-healthy", 0),
    clear: refused("custody-recover", "custody-healthy"),
  }],
  ["newer", () => seedRuns("2\n"), {
    startup: refused("startup-fence", "custody-format-newer"),
    recover: refused("custody-recover", "custody-format-newer"),
    clear: refused("custody-recover", "custody-format-newer"),
  }],
  ["partial", () => seedRuns("1"), {
    startup: refused("startup-fence", "custody-marker-partial"),
    recover: refused("custody-recover", "custody-marker-partial"),
    clear: [0, { event: "custody-recover", outcome: "cleared-partial" }, { "_runs": "dir" }],
  }],
];

describe("the caller table: --startup, --custody-recover and --clear-partial-marker (Rev 16 res. 1 item 3)", () => {
  const cells = states.flatMap(([state, seed, row]) => (["startup", "recover", "clear"] as const).map((caller) => [`${state} / ${caller}`, seed, caller, row[caller]] as const));
  it.each(cells)("%s", async (_name, seed, caller, [code, line, after]) => {
    await seed();
    const before = await listing();
    const kept = await inodes(files);
    const ran = await { startup, recover: () => recover(), clear: () => clear() }[caller]();
    expect(ran).toEqual({ code, line });
    expect(await listing()).toEqual(after === "unchanged" ? before : after);
    // A kept tree is never opened, renamed back or removed.
    const keptNow = await inodes(files);
    for (const [name, ino] of kept.filter(([name]) => String(name).startsWith("_runs.unknown-"))) expect(keptNow).toContainEqual([name, ino]);
  });

  it.skipIf(!root)("runs-dir-foreign: every caller refuses, nothing is renamed and the listing is unchanged", async () => {
    await seedRuns(undefined, runId);
    await chown(runs(), 65534, 65534);
    const before = await listing();
    expect(await startup()).toEqual({ code: 1, line: { event: "startup-fence", outcome: "refused", reason: "runs-dir-foreign" } });
    expect(await recover()).toEqual({ code: 1, line: { event: "custody-recover", outcome: "refused", reason: "runs-dir-foreign" } });
    expect(await clear()).toEqual({ code: 1, line: { event: "custody-recover", outcome: "refused", reason: "custody-not-partial" } });
    expect(await listing()).toEqual(before);
  });
});

describe("an interrupted recovery reruns to healthy (Rev 15 res. 2)", () => {
  // Each row seeds the state a stop after one of the three changes leaves: after the rename, after mkdir, mid-marker.
  it.each<[string, () => Promise<unknown>, boolean]>([
    ["after the rename", () => Promise.resolve(), false],
    ["after mkdir", () => seedRuns(), false],
    ["during the marker write, empty", () => seedRuns(""), true],
    ["during the marker write, the byte 1", () => seedRuns("1"), true],
  ])("%s", async (_name, seed, torn) => {
    await seedKept();
    await seed();
    const kept = await inodes(join(files, "_runs.unknown-20261210T101500Z"));
    if (torn) {
      expect((await recover()).line).toMatchObject({ outcome: "refused", reason: "custody-marker-partial" });
      expect((await clear()).code).toBe(0);
    }
    expect((await recover()).line).toEqual({ event: "custody-recover", outcome: "recovered", renamedDirs: 0 });
    expect(await classifyCustody(files)).toBe("healthy");
    expect((await stat(join(runs(), ".custody"))).mode & 0o777).toBe(0o600);
    expect(await inodes(join(files, "_runs.unknown-20261210T101500Z"))).toEqual(kept);
  });

  it("refuses an existing rename target, even an empty directory, and changes nothing", async () => {
    await seedRuns(undefined, runId);
    const now = Math.floor(Date.now() / 1000);
    for (let second = 0; second < 5; second += 1) await mkdir(join(files, `_runs.unknown-${new Date((now + second) * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`));
    const before = await readdir(files, { recursive: true });
    expect((await recover()).line).toMatchObject({ outcome: "refused", reason: "rename-target-exists" });
    expect(await readdir(files, { recursive: true })).toEqual(before);
  });
});

describe("--clear-partial-marker refuses everything but a torn marker alone (Rev 16 res. 1 items 4 and 7)", () => {
  it.each<[string, () => Promise<unknown>, string]>([
    ["1\\n", () => seedRuns("1\n"), "custody-healthy"],
    ["2\\n", () => seedRuns("2\n"), "custody-format-newer"],
    ["three bytes 1\\n\\n", () => seedRuns("1\n\n"), "custody-not-partial"],
    ["a link to a regular file", async () => { await seedRuns(); await writeFile(join(base, "one"), "1"); await symlink(join(base, "one"), join(runs(), ".custody")); }, "custody-not-partial"],
    ["a FIFO", async () => { await seedRuns(); await promisify(execFile)("mkfifo", [join(runs(), ".custody")]); }, "custody-not-partial"],
    ["a directory named .custody", async () => { await seedRuns(); await mkdir(join(runs(), ".custody")); }, "custody-not-partial"],
    ["17 bytes", () => seedRuns("1".repeat(17)), "custody-not-partial"],
    ["a non-empty _runs", () => seedRuns("1", runId), "custody-not-partial"],
    ["a dot-named entry beside the marker", () => seedRuns("", ".x"), "custody-not-partial"],
  ])("%s", async (_name, seed, reason) => {
    await seed();
    const before = await listing();
    expect((await clear()).line).toEqual({ event: "custody-recover", outcome: "refused", reason });
    expect(await listing()).toEqual(before);
  });

  it.skipIf(!root)("a marker of another user, and a _runs of another user", async () => {
    await seedRuns("1");
    await chown(join(runs(), ".custody"), 65534, 65534);
    expect((await clear()).line).toMatchObject({ reason: "custody-not-partial" });
    await chown(runs(), 65534, 65534);
    expect((await clear()).line).toMatchObject({ reason: "custody-not-partial" });
    expect(await readdir(runs())).toEqual([".custody"]);
  });
});

describe("the --op lock (Rev 14 res. 1 item 3, Rev 15 res. 4, Rev 16 res. 4)", () => {
  const lockOf = (op: string) => join(base, `.cleanup-lock-${op}`);

  it("refuses a malformed op id, a stale or future one and a missing Pod UID before touching any file", async () => {
    await seedRuns("1");
    const tail = "a".repeat(26);
    for (const op of ["op-1", "op-123/../x", `op-1765400000-${tail.toUpperCase()}`, `op-1765400000-${tail.slice(1)}`, `op-1765400000-${tail}a`, ""]) {
      expect((await clear(op)).line).toMatchObject({ outcome: "refused", reason: "op-invalid" });
    }
    expect((await cli(["--clear-partial-marker", files])).line).toMatchObject({ reason: "op-invalid" });
    expect((await clear(opId(901))).line).toMatchObject({ reason: "op-expired" });
    expect((await clear(opId(-61))).line).toMatchObject({ reason: "op-future" });
    for (const uid of ["", "not-a-uuid"]) expect((await cli(["--clear-partial-marker", files, "--op", opId()], { AGENT_CORE_POD_UID: uid })).line).toMatchObject({ reason: "pod-uid-missing" });
    expect((await cli(["--clear-partial-marker", files, "--op", opId()], {})).line).toMatchObject({ reason: "pod-uid-missing" });
    expect(await readdir(base)).toEqual(["files"]);
    expect(await listing()).toEqual({ "_runs": "dir", "_runs/.custody": "1" });
  });

  it("takes the lock first, 0600 with the op and the Pod UID, and an existing one exits 123 with no change", async () => {
    await seedRuns("1");
    for (const age of [899, -59]) {
      const op = opId(age);
      expect(await clear(op)).toMatchObject({ code: 0 });
      expect(await readFile(lockOf(op), "utf8")).toBe(`op=${op}\npod=${podUid}\n`);
      expect((await stat(lockOf(op))).mode & 0o777).toBe(0o600);
      await writeFile(join(runs(), ".custody"), "1");
    }
    const op = opId();
    await writeFile(lockOf(op), "held");
    expect(await clear(op)).toEqual({ code: 123, line: { event: "custody-recover", outcome: "refused", reason: "op-lock-held" } });
    expect(await readFile(join(runs(), ".custody"), "utf8")).toBe("1");
  });

  it.skipIf(root)("exits 124 when the lock cannot be made for any other reason", async () => {
    await seedRuns("1");
    await chmod(base, 0o500);
    try {
      expect(await clear()).toEqual({ code: 124, line: { event: "custody-recover", outcome: "refused", reason: "op-lock-held" } });
    } finally {
      await chmod(base, 0o700);
    }
    expect(await readFile(join(runs(), ".custody"), "utf8")).toBe("1");
  });
});
