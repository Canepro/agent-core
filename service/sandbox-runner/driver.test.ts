import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { RunnerConfig } from "./admission.ts";
import { BoxDriver, type ExecRequest } from "./driver.ts";
import { conversationLabel, instanceLabel, ownerLabel } from "./docker-spec.ts";
import { FakeDocker, testConfig, testImage } from "./test/fake-docker.ts";

// The disposable box lifecycle against the fake daemon: one box per conversation and a host limit, the deadline kill,
// removal confirmed by a 404 before a result returns, reaping by owner label, and fixed failure reasons.

const image = { ref: `box@${testImage}`, id: testImage, inheritedEnvKeys: ["SYNTHETIC_TOKEN"] };
const conversation = (threadId = "thread-1") => ({ agentId: "agent-1", roomId: "room-1", threadId });
const request = (overrides: Partial<ExecRequest> = {}): ExecRequest => ({ conversation: conversation(), command: "echo synthetic", files: false, ...overrides });
const made: string[] = [];
afterAll(async () => { for (const dir of made) await rm(dir, { recursive: true, force: true }); });

function driverFor(docker = new FakeDocker(), config: RunnerConfig = testConfig()) {
  return { docker, driver: new BoxDriver({ config, image, docker }) };
}
const capabilities = { docker: true, runsc: false, kvm: false, seccomp: true };

describe("one disposable box per command", () => {
  it("runs, returns its output, and returns only after the box is removed and confirmed gone", async () => {
    const { docker, driver } = driverFor();
    docker.behaviour = { exitCode: 3, hang: false, stdout: "synthetic out", stderr: "synthetic err" };
    const result = await driver.exec(request());
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, stdout: "synthetic out", stderr: "synthetic err", truncated: false });
    expect(docker.calls).toEqual(["createContainer", "attachOutput", "startContainer", "waitContainer", "removeContainer", "inspectContainer"]);
    expect(docker.created[0]?.Image).toBe(image.id);
    expect(docker.boxes.size).toBe(0);
    expect(driver.leases).toBe(0);
  });

  it("cuts each stream at the configured output bytes", async () => {
    const { docker, driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_MAX_OUTPUT_BYTES: "1024" }));
    docker.behaviour = { exitCode: 0, hang: false, stdout: "x".repeat(5000), stderr: "" };
    const result = await driver.exec(request());
    expect(result.stdout).toHaveLength(1024);
    expect(result.truncated).toBe(true);
  });

  it("allows one box per conversation and no more than the host limit", async () => {
    const { docker, driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_CONCURRENCY: "2" }));
    docker.behaviour = { ...docker.behaviour, hang: true };
    const first = driver.exec(request({ timeoutSeconds: 1 }));
    await expect(driver.exec(request())).rejects.toMatchObject({ reason: "capacity" });
    const second = driver.exec(request({ conversation: conversation("thread-2"), timeoutSeconds: 1 }));
    await expect(driver.exec(request({ conversation: conversation("thread-3") }))).rejects.toMatchObject({ reason: "capacity" });
    await Promise.all([first, second]);
    expect(driver.leases).toBe(0);
  });

  it("refuses one of two simultaneous exec calls for the same conversation while the other finishes cleanly", async () => {
    const { docker, driver } = driverFor();
    docker.behaviour = { ...docker.behaviour, hang: true };
    const settled = await Promise.allSettled([
      driver.exec(request({ timeoutSeconds: 1 })),
      driver.exec(request({ timeoutSeconds: 1 })),
    ]);
    const fulfilled = settled.filter((item) => item.status === "fulfilled");
    const rejected = settled.filter((item) => item.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ reason: "capacity" });
    expect(docker.boxes.size).toBe(0);
    expect(driver.leases).toBe(0);
  });

  it("confirms removal and releases the lease when attachOutput or startContainer fails after create", async () => {
    const attach = driverFor();
    attach.docker.failures.set("attachOutput", Object.assign(new Error("attach failed"), { code: "ECONNRESET" }));
    await expect(attach.driver.exec(request())).rejects.toMatchObject({ reason: "transport" });
    expect(attach.docker.calls).toEqual(["createContainer", "attachOutput", "removeContainer", "inspectContainer"]);
    expect(attach.docker.boxes.size).toBe(0);
    expect(attach.driver.leases).toBe(0);

    const start = driverFor();
    start.docker.failures.set("startContainer", new Error("start failed"));
    await expect(start.driver.exec(request())).rejects.toMatchObject({ reason: "runner-failed" });
    expect(start.docker.attachSignals[0]?.aborted).toBe(true);
    expect(start.docker.calls).toEqual(["createContainer", "attachOutput", "startContainer", "removeContainer", "inspectContainer"]);
    expect(start.docker.boxes.size).toBe(0);
    expect(start.driver.leases).toBe(0);
  });

  it("kills a box at its deadline and still confirms removal", async () => {
    const { docker, driver } = driverFor();
    docker.behaviour = { exitCode: 0, hang: true, stdout: "partial", stderr: "" };
    const result = await driver.exec(request({ timeoutSeconds: 1 }));
    expect(result).toMatchObject({ timedOut: true, exitCode: 137, stdout: "partial" });
    expect(result.durationMs).toBeGreaterThanOrEqual(900);
    expect(docker.calls).toContain("killContainer");
    expect(docker.boxes.size).toBe(0);
  });

  it("keeps the conversation's lease when removal is not confirmed, until the reaper removes the box", async () => {
    const { docker, driver } = driverFor();
    docker.keepRemoved = true;
    await expect(driver.exec(request())).rejects.toMatchObject({ reason: "runner-failed" });
    expect(driver.leases).toBe(1);
    await expect(driver.exec(request())).rejects.toMatchObject({ reason: "capacity" });
    docker.keepRemoved = false;
    expect(await driver.reap()).toBe(1);
    expect(driver.leases).toBe(0);
    await expect(driver.exec(request())).resolves.toMatchObject({ exitCode: 0 });
  });
});

describe("reaping and failures", () => {
  it("removes only this runner's boxes at startup, by exact id", async () => {
    const docker = new FakeDocker();
    const orphan = docker.addBox({ [ownerLabel]: "sandbox-runner", [conversationLabel]: "c".repeat(64) });
    const foreign = docker.addBox({ [ownerLabel]: "another-runner" });
    const { driver } = driverFor(docker);
    await driver.start();
    driver.close();
    expect([...docker.boxes.keys()]).toEqual([foreign]);
    expect(docker.boxes.has(orphan)).toBe(false);
  });

  it("leaves another live runner's young boxes and reaps them once older than any command could run", async () => {
    const docker = new FakeDocker();
    const now = Math.floor(Date.now() / 1000);
    const young = docker.addBox({ [ownerLabel]: "sandbox-runner", [instanceLabel]: "another-process" }, now - 10);
    const old = docker.addBox({ [ownerLabel]: "sandbox-runner", [instanceLabel]: "another-process" }, now - (30 + 61));
    const { driver } = driverFor(docker);
    expect(await driver.reap()).toBe(1);
    expect([...docker.boxes.keys()]).toEqual([young]);
    expect(docker.boxes.has(old)).toBe(false);
  });

  it("refuses every command while the host does not enforce seccomp", async () => {
    const docker = new FakeDocker();
    const driver = new BoxDriver({ config: testConfig(), image, docker, probe: () => Promise.resolve({ ...capabilities, seccomp: false }) });
    await driver.start();
    await expect(driver.exec(request())).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(docker.created).toHaveLength(0);
    driver.close();
    const ready = new BoxDriver({ config: testConfig(), image, docker, probe: () => Promise.resolve(capabilities) });
    await ready.start();
    await expect(ready.exec(request())).resolves.toMatchObject({ exitCode: 0 });
    ready.close();
  });

  it("drains: takes no new command, kills and removes every running box and counts confirmed removals once", async () => {
    const { docker, driver } = driverFor();
    docker.behaviour = { ...docker.behaviour, hang: true };
    const running = driver.exec(request({ timeoutSeconds: 300 }));
    await vi.waitFor(() => { expect(docker.calls).toContain("startContainer"); });
    expect(await driver.drain()).toBe(1);
    await expect(running).rejects.toMatchObject({ reason: "timeout" });
    expect(docker.boxes.size).toBe(0);
    expect(driver.leases).toBe(0);
    await expect(driver.exec(request({ conversation: conversation("thread-2") }))).rejects.toMatchObject({ reason: "capacity" });

    // Pre-create abort does not count a container removal.
    const pre = driverFor();
    let releaseCreate!: () => void;
    const origCreate = pre.docker.createContainer.bind(pre.docker);
    vi.spyOn(pre.docker, "createContainer").mockImplementationOnce(async (name, spec) => {
      await new Promise<void>((resolve) => { releaseCreate = resolve; });
      pre.docker.failures.set("createContainer", new Error("create failed"));
      return origCreate(name, spec);
    });
    const pendingCreate = pre.driver.exec(request());
    await vi.waitFor(() => { expect(releaseCreate).toBeTypeOf("function"); });
    const drainPre = pre.driver.drain();
    releaseCreate();
    expect(await drainPre).toBe(0);
    await expect(pendingCreate).rejects.toMatchObject({ reason: "runner-failed" });

    // Failed inline removeConfirmed followed by reap() counts the container once, not twice.
    const fallback = driverFor();
    fallback.docker.behaviour = { ...fallback.docker.behaviour, hang: true };
    fallback.docker.keepRemoved = true;
    const origList = fallback.docker.listContainers.bind(fallback.docker);
    vi.spyOn(fallback.docker, "listContainers").mockImplementationOnce(async (label) => {
      fallback.docker.keepRemoved = false;
      return origList(label);
    });
    const stuck = fallback.driver.exec(request({ timeoutSeconds: 300 }));
    await vi.waitFor(() => { expect(fallback.docker.calls).toContain("startContainer"); });
    expect(await fallback.driver.drain()).toBe(1);
    await expect(stuck).rejects.toMatchObject({ reason: "runner-failed" });
    expect(fallback.docker.boxes.size).toBe(0);
    expect(fallback.driver.leases).toBe(0);
  });

  it("maps every failure to a fixed reason with nothing of the raw error", async () => {
    const cases: [Error, string][] = [
      [Object.assign(new Error("connect ECONNREFUSED /var/run/docker.sock"), { code: "ECONNREFUSED" }), "transport"],
      [Object.assign(new Error("connect EACCES /var/run/docker.sock"), { code: "EACCES" }), "auth"],
      [Object.assign(new Error("(HTTP code 403) forbidden"), { statusCode: 403 }), "auth"],
      [Object.assign(new Error("aborted"), { name: "AbortError" }), "timeout"],
      [new Error("/srv/ws/agent-1 container 0123abcd failed"), "runner-failed"],
    ];
    for (const [error, reason] of cases) {
      const { docker, driver } = driverFor();
      docker.failures.set("createContainer", error);
      const thrown = await driver.exec(request()).catch((caught: unknown) => caught as Error);
      expect(thrown).toMatchObject({ reason, message: reason });
      expect(driver.leases).toBe(0);
    }
  });
});

describe("conversation files", () => {
  async function workspace() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "sandbox-runner-")));
    made.push(root);
    await mkdir(join(root, "agent-1", "room-1", "thread-1"), { recursive: true });
    await mkdir(join(root, "agent-1", "room-1", "_room"));
    return root;
  }

  it("keeps browser staging out of command mounts even when the requested folder exists", async () => {
    const root = await workspace();
    const { driver, docker } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root }));
    await mkdir(join(root, "_browser", "room-1", "thread-1"), { recursive: true });
    await expect(driver.exec(request({ files: { room: ["_browser", "room-1"], thread: "thread-1", includeRoom: false } }))).rejects.toMatchObject({ reason: "runner-failed" });
    expect(docker.created).toHaveLength(0);
  });

  it("refuses a caller path or a linked browser stage before a box is made", async () => {
    const root = await workspace(), id = "a".repeat(24);
    const config = testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root, SANDBOX_RUNNER_BROWSER_IMAGE: testImage });
    const docker = new FakeDocker(), driver = new BoxDriver({ config, image, browserImage: { ...image, ref: testImage }, docker });
    await mkdir(join(root, "_browser"));
    await symlink(root, join(root, "_browser", id));
    // `..` names the workspace root itself; the id is a link to it.
    for (const stage of ["..", id]) await expect(driver.render(conversation(), "html", stage)).rejects.toMatchObject({ reason: "runner-failed" });
    expect(docker.created).toHaveLength(0);
  });

  it("mounts the real thread and room folders and refuses a linked folder or a working folder outside them", async () => {
    const root = await workspace();
    const { docker, driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root }));
    await driver.exec(request({ files: { room: ["agent-1", "room-1"], thread: "thread-1" } }));
    expect(docker.created[0]?.HostConfig.Mounts.map((mount) => [mount.Source, mount.Target, mount.ReadOnly])).toEqual([
      [join(root, "agent-1", "room-1", "thread-1"), "/workspace", false],
      [join(root, "agent-1", "room-1", "_room"), "/workspace/_room", true],
    ]);
    // The empty mount point made for the room's files goes with the box.
    await expect(lstat(join(root, "agent-1", "room-1", "thread-1", "_room"))).rejects.toMatchObject({ code: "ENOENT" });
    await symlink(join(root, "agent-1", "room-1", "thread-1"), join(root, "agent-1", "room-1", "linked"));
    // Create real backing dirs for reserved-segment and wrong-depth layouts so each refusal proves the layout guard.
    for (const dir of [
      join(root, "agent-1", "_room", "thread-1"),
      join(root, "agent-1", "_room", "_room"),
      join(root, "_room", "room-1", "thread-1"),
      join(root, "_room", "room-1", "_room"),
      join(root, "agent-1", "thread-1"),
      join(root, "agent-1", "room-1", "extra", "thread-1"),
      join(root, "agent-1", "room-1", "extra", "_room"),
    ]) {
      await mkdir(dir, { recursive: true });
    }
    for (const refused of [
      request({ files: { room: ["agent-1", "room-1"], thread: "linked" } }),
      request({ files: { room: ["agent-1", "room-1"], thread: "_room" } }),
      request({ files: { room: ["agent-1", "_room"], thread: "thread-1" } }),
      request({ files: { room: ["_room", "room-1"], thread: "thread-1" } }),
      request({ files: { room: ["agent-1"] as unknown as [string, string], thread: "thread-1" } }),
      request({ files: { room: ["agent-1", "room-1", "extra"] as unknown as [string, string], thread: "thread-1" } }),
      request({ files: { room: ["agent-1", "room-1"], thread: "../../etc" } }),
      request({ files: { room: ["..", "room-1"], thread: "thread-1" } }),
      request({ files: { room: ["agent-1", "room-1"], thread: "thread-1" }, cwd: "/workspace/../etc" }),
    ]) {
      await expect(driver.exec(refused)).rejects.toMatchObject({ reason: "runner-failed" });
    }
    expect(docker.created).toHaveLength(1);

    const linkedRoot = join(root, "..", `linked-ws-${String(Date.now())}`);
    made.push(linkedRoot);
    await symlink(root, linkedRoot);
    const linked = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: linkedRoot }));
    await expect(linked.driver.exec(request({ files: { room: ["agent-1", "room-1"], thread: "thread-1" } }))).rejects.toMatchObject({ reason: "runner-failed" });
    expect(linked.docker.created).toHaveLength(0);
  });

  it("refuses a second conversation targeting the same thread folder with capacity until the first finishes and is confirmed removed", async () => {
    const root = await workspace();
    const { docker, driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root, SANDBOX_RUNNER_CONCURRENCY: "2" }));
    docker.behaviour = { ...docker.behaviour, hang: true };
    const files = { room: ["agent-1", "room-1"] as const, thread: "thread-1" };
    const settled = await Promise.allSettled([
      driver.exec(request({ conversation: conversation("thread-1"), files, timeoutSeconds: 1 })),
      driver.exec(request({ conversation: conversation("thread-2"), files, timeoutSeconds: 1 })),
    ]);
    const fulfilled = settled.filter((item) => item.status === "fulfilled");
    const rejected = settled.filter((item) => item.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ reason: "capacity" });
    expect(docker.created).toHaveLength(1);
    expect(driver.leases).toBe(0);

    docker.behaviour = { ...docker.behaviour, hang: false };
    await expect(driver.exec(request({ conversation: conversation("thread-2"), files }))).resolves.toMatchObject({ exitCode: 0 });
    expect(docker.created).toHaveLength(2);

    docker.keepRemoved = true;
    await expect(driver.exec(request({ conversation: conversation("thread-1"), files }))).rejects.toMatchObject({ reason: "runner-failed" });
    await expect(driver.exec(request({ conversation: conversation("thread-2"), files }))).rejects.toMatchObject({ reason: "capacity" });
    docker.keepRemoved = false;
    expect(await driver.reap()).toBe(1);
    await expect(driver.exec(request({ conversation: conversation("thread-2"), files }))).resolves.toMatchObject({ exitCode: 0 });
  });

  it("mounts the thread folder alone when the room's files are not in reach, and refuses a cwd in _room", async () => {
    const root = await workspace();
    const { docker, driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root }));
    const files = { room: ["agent-1", "room-1"] as const, thread: "thread-1", includeRoom: false };
    await driver.exec(request({ files }));
    expect(docker.created[0]?.HostConfig.Mounts.map((mount) => [mount.Source, mount.Target, mount.ReadOnly])).toEqual([
      [join(root, "agent-1", "room-1", "thread-1"), "/workspace", false],
    ]);
    await expect(lstat(join(root, "agent-1", "room-1", "thread-1", "_room"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(driver.exec(request({ files, cwd: "/workspace/_room" }))).rejects.toMatchObject({ reason: "runner-failed" });
    expect(docker.created).toHaveLength(1);
  });

  it("keeps a _room folder a command filled", async () => {
    const root = await workspace();
    const { driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root }));
    await mkdir(join(root, "agent-1", "room-1", "thread-1", "_room"));
    await writeFile(join(root, "agent-1", "room-1", "thread-1", "_room", "kept"), "synthetic");
    await driver.exec(request({ files: { room: ["agent-1", "room-1"], thread: "thread-1" } }));
    expect((await lstat(join(root, "agent-1", "room-1", "thread-1", "_room", "kept"))).isFile()).toBe(true);
  });

  it("gives a box without files no mount and restricts cwd to /tmp", async () => {
    const { docker, driver } = driverFor(undefined, testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: await workspace() }));
    await driver.exec(request());
    expect(docker.created[0]?.HostConfig.Mounts).toEqual([]);
    expect(docker.created[0]?.WorkingDir).toBe("/tmp");
    await expect(driver.exec(request({ cwd: "/tmp/sub" }))).rejects.toMatchObject({ reason: "runner-failed" });
    expect(docker.created).toHaveLength(1);
  });
});
