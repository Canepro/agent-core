import { adminCoordinator } from "../../service/admin/coordinator.ts";
import { skillDocuments } from "../../service/admin/skill-documents.ts";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createAdminApp, listenAdmin } from "../../service/admin/http.ts";
import type { AdminStore } from "../../service/admin/store.ts";
import { tokenCache } from "../../service/admin/tokens.ts";
import { bearerDigest } from "../../service/consumers/admin-token.ts";
import { loadSkills, readSource } from "../../service/skills.ts";
import { skillUnion } from "../../service/team.ts";
import { tokenTestTeam } from "../../service/test/token-agent.ts";
import { parseRegistry } from "../../service/token-agent/model.ts";
import type { Queryable } from "../../service/token-agent/state.ts";
import { cleanup, cli, type Fixture, fixture } from "./test/harness.ts";

// Real CLI, admin listener, git and engine skill loader. Only Docker is a stand-in: the admin read sees the new
// source once the recorded engine restart happens. An early swap or an unverified restart must not look successful.
let f: Fixture, dir: string, before: string, version: string, invalid: string, close: (() => Promise<void>) | undefined;
let healthy = true;
const mountAt = (path: string) => { writeFileSync(join(f.fake, "mount"), path); };
const update = (commit: string, ...args: string[]) => cli(f, ["skills", "update", commit, f.skills, "--compose", ...args]);
beforeAll(async () => {
  f = fixture();
  dir = join(f.root, "skills");
  cpSync(join(f.skills, "skills"), join(dir, "skills"), { recursive: true });
  const prior = JSON.parse(readFileSync(join(f.checkout, "teams", "ledger", "skills.json"), "utf8")) as { commit: string; repository: string };
  writeFileSync(join(dir, "pin.json"), JSON.stringify({ ...prior, skills: ["ledger-skill", "retired"] }));
  mkdirSync(join(dir, "skills", "retired"));
  writeFileSync(join(dir, "skills", "retired", "SKILL.md"), "---\nname: retired\ndescription: Old steps.\n---\n\nOld.\n");
  writeFileSync(join(dir, "skills-needs.json"), JSON.stringify({ "ledger-skill": { needs: ["docs"] } }));
  before = readFileSync(join(dir, "pin.json"), "utf8");
  mountAt(dir);
  const skills = readSource(dir);
  const loaded = await loadSkills(dir, skillUnion(skills));
  const team = { ...tokenTestTeam(), skills, skillCatalogue: loaded.catalogue };
  writeFileSync(join(f.skills, "skills", "ledger-skill", "SKILL.md"), "---\nname: ledger-skill\ndescription: New steps.\n---\n\nUpdated.\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: f.skills }).toString().trim();
  git("commit", "-qam", "new steps");
  version = git("rev-parse", "HEAD");
  writeFileSync(join(f.skills, "skills", "ledger-skill", "SKILL.md"), "no front matter or name\nprivate steps\n");
  git("commit", "-qam", "unloadable steps");
  invalid = git("rev-parse", "HEAD");
  const { agents } = parseRegistry({ agents: ["reader", "other", "saved"].map((id) => ({
    agent: { agentId: id, userId: "bot-" + id, username: id + "-bot", ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
    tokenFile: "/hidden/token", profile: { instructions: "hidden instructions", ...(id === "reader" ? { tools: ["docs_search", "docs_read"] } : { tools: [], skills: { commit: skills?.commit, ids: id === "saved" ? ["retired"] : [] } }) },
  })) });
  const db: Queryable = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
  const store: AdminStore = { schema: "agent_memory", init: () => Promise.resolve(), withFence: (work) => work(db) };
  const bearer = randomBytes(32).toString("base64url"), file = join(f.root, "bearer");
  writeFileSync(file, bearer, { mode: 0o600 });
  const coordinator = adminCoordinator({ store, db, documents: [], log: () => undefined });
  await coordinator.start();
  const app = createAdminApp({ mode: "hybrid", coordinator: () => coordinator, skillPackages: skillDocuments(join(f.root, "added"), skillUnion(skills), false), rootDigest: bearerDigest(bearer), tokens: tokenCache(store, db), store, db, log: () => undefined,
    skills: () => ({ settings: { team: { ...team, skills: existsSync(join(f.fake, "restart")) ? readSource(readFileSync(join(f.fake, "mount"), "utf8")) : skills } }, entries: agents, healthy }),
  });
  const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, () => undefined);
  close = () => listener.close();
  const origin = "http://127.0.0.1:" + String(listener.port);
  writeFileSync(join(f.fake, "bin", "docker"), `#!/bin/sh
case "$1" in
  context) echo unix:///synthetic ;;
  compose) echo "${"a".repeat(64)}" ;;
  inspect) printf '%s\\n' "$(cat "$FAKE/mount")" "127.0.0.1:${String(listener.port)}" ;;
  restart)
    if [ -f "$FAKE/always-refuse" ]; then exit 1; fi
    if [ -f "$FAKE/refuse-once" ]; then mv "$FAKE/refuse-once" "$FAKE/refused"; exit 1; fi
    touch "$FAKE/restart" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  expect((await cli(f, ["self", "targets", "add", "test", "--team", "ledger", "--driver", "remote", "--admin", origin, "--token-file", file, "--apply", "--yes"])).code).toBe(0);
});
afterAll(async () => { await close?.(); cleanup(f); });

it("previews the same folder the engine reads, without installing or disclosing the instructions", async () => {
  const guide = join(f.root, "guide");
  mkdirSync(guide);
  writeFileSync(join(guide, "SKILL.md"), "---\nname: guide\ndescription: Check a reference.\n---\n\nPrivate procedure.\n");
  const result = await cli(f, ["skills", "add", guide]);
  expect(result.code).toBe(0);
  expect(result.stdout).toMatch(/SHA-256 [0-9a-f]{64}/);
  expect(result.stdout).not.toContain("Private procedure");
  expect(existsSync(join(f.root, "added"))).toBe(false);
  expect((await cli(f, ["skills", "remove", "ledger-skill"])).code).toBe(2);
});

it("rejects hidden entries in a skill folder without naming them and keeps list JSON rows separate from added packages", async () => {
  const dotted = join(f.root, "dotted");
  mkdirSync(dotted);
  writeFileSync(join(dotted, "SKILL.md"), "---\nname: dotted\ndescription: Check a reference.\n---\n\nSteps.\n");
  writeFileSync(join(dotted, ".secret-dotfile"), "hidden\n");
  const refused = await cli(f, ["skills", "add", dotted]);
  expect(refused.code).toBe(2);
  expect(refused.stdout).toMatch(/^BLOCKED +Remove hidden files or folders/);
  expect(refused.stdout + refused.stderr).not.toContain(".secret-dotfile");
  expect(existsSync(join(f.root, "added"))).toBe(false);
  const listJson = await cli(f, ["skills", "list", "--json"]);
  expect(listJson.code).toBe(0);
  const parsed = JSON.parse(listJson.stdout) as { rows: { id: string }[]; added: unknown[] };
  expect(parsed.rows.map((row) => row.id)).toEqual(["reader", "other", "saved"]);
  expect(parsed.added).toEqual([]);
});

it("lists the same skill for both agents with their own state, even when unticked", async () => {
  const list = await cli(f, ["skills", "list"]);
  expect(list.stdout).toMatch(/reader.*ledger-skill.*ready/);
  expect(list.stdout).toMatch(/other.*ledger-skill.*greyed.*Docs search/);
  expect(list.stdout).not.toContain("hidden");
});

it("refuses an unknown commit with a next step and leaves the source and engine untouched", async () => {
  const result = await update("d".repeat(40), "--apply", "--yes");
  expect(result.stdout).toMatch(/^BLOCKED.*\nNext +agent-core skills list/m);
  expect(readFileSync(join(dir, "pin.json"), "utf8")).toBe(before);
  expect(existsSync(join(f.fake, "restart"))).toBe(false);
});

it("leaves an image-based deployment move to a release even with --apply and names retired skills", async () => {
  const result = await cli(f, ["skills", "update", version, f.skills, "--pin", join(dir, "pin.json"), "--apply", "--yes"]);
  expect(result.stdout).toContain("Image deployment plan only");
  expect(result.stdout).toMatch(/reader.*loses: retired/);
  expect(result.code).toBe(2);
  expect(readFileSync(join(dir, "pin.json"), "utf8")).toBe(before);
  expect(existsSync(join(f.fake, "restart"))).toBe(false);
});

it("blocks an unloadable SKILL.md during preview without revealing its contents", async () => {
  const plan = await update(invalid);
  expect(plan.stdout).toMatch(/^BLOCKED.*load/);
  expect(plan.stdout + plan.stderr).not.toContain("private steps");
  expect(existsSync(join(f.fake, "restart"))).toBe(false);
});

it("shows the host's Compose admin setup when the listener cannot be reached", async () => {
  const target = ["self", "targets", "add", "offline", "--team", "ledger", "--driver", "remote", "--admin", "http://127.0.0.1:1"];
  expect((await cli(f, [...target, "--token-file", join(f.root, "bearer"), "--apply", "--yes"])).code).toBe(0);
  const result = await update(version, "--target", "offline");
  expect(result.stdout).toContain("compose.admin.yml");
  expect(result.stdout).toContain("http://127.0.0.1:8091");
});

it.skipIf(process.getuid?.() === 0)("reports a non-writable parent without suggesting stale lock recovery", async () => {
  chmodSync(f.root, 0o500);
  try {
    const result = await update(version, "--apply", "--yes");
    expect(result.stdout).toMatch(/^BLOCKED.*write beside.*\nNext +.*access/im);
    expect(result.stdout).not.toContain("stale lock");
    expect(existsSync(join(f.fake, "restart"))).toBe(false);
  } finally { chmodSync(f.root, 0o700); }
});

it("names an interrupted update's lock and tells the operator to check before moving it", async () => {
  const lock = join(f.root, ".skills-update");
  mkdirSync(lock);
  try {
    const result = await update(version, "--apply", "--yes");
    expect(result.stdout).toContain(lock);
    expect(result.stdout).toMatch(/no update is running.*previous.*move/i);
  } finally { rmSync(lock, { recursive: true }); }
});

it("points to the restored mount if the recovery restart also fails", async () => {
  const flag = join(f.fake, "always-refuse");
  writeFileSync(flag, "");
  try {
    const result = await update(version, "--apply", "--yes");
    expect(result.stdout).toContain(dir);
    expect(result.stdout).toMatch(/Next +docker compose logs engine/);
    expect(result.stdout).not.toContain(".skills-update/previous");
    expect(readFileSync(join(dir, "pin.json"), "utf8")).toBe(before);
  } finally { rmSync(flag); }
});

// A root operator can manage a private parent while the engine only sees the mounted child.
async function privateMount(check: () => Promise<void>) {
  const original = join(f.root, "original");
  renameSync(dir, original);
  try {
    cpSync(original, dir, { recursive: true });
    chmodSync(dir, 0o700);
    if (process.getuid?.() === 0) chownSync(dir, 1000, 1000);
    await check();
  } finally {
    rmSync(join(f.fake, "restart"), { force: true });
    rmSync(dir, { recursive: true, force: true });
    renameSync(original, dir);
  }
}

// The parent, or a folder above it, that another account can move: refused before the lock, with no restart.
async function refusedBeforeLock(parent: string, unsafe: () => void) {
  let sawLock = false;
  const changes = watch(parent, (_, name) => { if (name === ".skills-update") sawLock = true; });
  try {
    unsafe();
    const result = await update(version, "--apply", "--yes");
    expect(result.stdout).toMatch(/^BLOCKED +The folder above skills, or a folder above it, belongs to another user or others can write to it\./);
    expect(result.stdout).toContain(`Run as the user that owns ${parent}. Remove group and other write access from it and every folder above it, and for a root run make ${parent} mode 0700.`);
    expect(sawLock).toBe(false);
    expect(existsSync(join(f.fake, "restart"))).toBe(false);
  } finally { changes.close(); }
}

it("rejects an unsafe parent before creating the update lock", () => privateMount(async () => {
  const { uid, gid } = statSync(f.root);
  try {
    await refusedBeforeLock(f.root, () => { if (uid === 0) chownSync(f.root, 1000, 1000); else chmodSync(f.root, 0o720); });
  } finally {
    if (uid === 0) chownSync(f.root, uid, gid);
    else chmodSync(f.root, 0o700);
  }
}));

it("denies a private parent inside a folder another account can change", async () => {
  const outer = join(f.root, "outer"), engine = join(outer, "engine");
  mkdirSync(engine, { recursive: true, mode: 0o700 });
  cpSync(dir, join(engine, "skills"), { recursive: true });
  mountAt(join(engine, "skills"));
  try {
    await refusedBeforeLock(engine, () => { if (process.getuid?.() === 0) chownSync(outer, 1000, 1000); else chmodSync(outer, 0o770); });
  } finally {
    mountAt(dir);
    rmSync(join(f.fake, "restart"), { force: true });
    rmSync(outer, { recursive: true, force: true });
  }
});

it.runIf(process.getuid?.() === 0)("requires a root run's parent to be mode 0700", () => privateMount(async () => {
  try {
    await refusedBeforeLock(f.root, () => { chmodSync(f.root, 0o750); });
  } finally { chmodSync(f.root, 0o700); }
}));

it("keeps the private tree readable by the engine after an update", () => privateMount(async () => {
  const { uid, gid } = statSync(dir);
  const applied = await update(version, "--apply", "--yes");
  expect(applied.code, applied.stdout).toBe(0);
  const files = ["pin.json", "skills-needs.json", "skills/ledger-skill/SKILL.md"];
  if (process.getuid?.() === 0) expect(spawnSync("/bin/cat", files, { cwd: dir, uid, gid, stdio: "ignore" }).status).toBe(0);
  for (const path of [".", "skills", "skills/ledger-skill", ...files]) {
    const stat = statSync(join(dir, path));
    expect([stat.uid, stat.gid, stat.mode & 0o777]).toEqual([uid, gid, files.includes(path) ? 0o600 : 0o700]);
  }
}));

it.runIf(process.getuid?.() === 0 && existsSync("/usr/bin/setpriv"))("stops before swapping if ownership cannot be preserved", () => privateMount(async () => {
  const old = statSync(dir);
  const args = ["--bounding-set=-chown", process.execPath, join(f.checkout, "tools/cli/main.ts"), "skills", "update", version, f.skills, "--compose", "--apply", "--yes"];
  const output = await new Promise<string>((resolve) => {
    execFile("/usr/bin/setpriv", args, { cwd: f.root, env: f.env }, (_, stdout) => { resolve(stdout); });
  });
  expect(output).toMatch(/^BLOCKED.*owner.*\nNext +/im);
  expect(statSync(dir).ino).toBe(old.ino);
  expect(readFileSync(join(dir, "pin.json"), "utf8")).toBe(before);
  expect(existsSync(join(f.fake, "restart"))).toBe(false);
}));

it("previews affected agents, requires health, then restarts and verifies the loaded version without a build", async () => {
  const preview = await update(version);
  expect(preview.stdout).toContain("Plan only");
  expect(preview.stdout).toMatch(/reader.*ledger-skill/);
  expect(preview.stdout).not.toContain("other");
  expect(preview.stdout).toMatch(/restart.*cut off/i);
  expect(preview.stdout).toMatch(/Keeps skills-needs.json.*--pin/);
  healthy = false;
  expect((await update(version, "--apply", "--yes")).code).toBe(2);
  healthy = true;
  expect(readFileSync(join(dir, "pin.json"), "utf8")).toBe(before);
  expect(existsSync(join(f.fake, "restart"))).toBe(false);
  writeFileSync(join(f.fake, "refuse-once"), "");
  const rolledBack = await update(version, "--apply", "--yes");
  expect(rolledBack.stdout).toContain("previous skills were restored and verified");
  expect(readFileSync(join(dir, "pin.json"), "utf8")).toBe(before);
  rmSync(join(f.fake, "restart"));
  const applied = await update(version, "--apply", "--yes");
  expect(applied.code, applied.stdout).toBe(0);
  const after = await cli(f, ["skills", "list"]);
  expect(after.stdout).toContain(version);
  expect(after.stdout).toMatch(/saved.*retired.*gone/);
  const loaded = await loadSkills(dir, skillUnion(readSource(dir)));
  expect(loaded.catalogue.entries.get("ledger-skill")).toMatchObject({ summary: "New steps.", needs: { needs: ["docs"] } });
});
