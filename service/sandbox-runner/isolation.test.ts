import { describe, expect, it } from "vitest";
import { SettingError } from "../setting-error.ts";
import { BoxDriver } from "./driver.ts";
import { assertIsolationAvailable, type HostProbe, parseIsolation, probeHost, RunnerError, runDoctor, seccompEnforced } from "./isolation.ts";
import { browserOnlineIsolationState } from "./protocol.ts";
import { FakeDocker, testConfig, testImage } from "./test/fake-docker.ts";
import { type WorkspaceMount, workspaceMount } from "./workspace-mount.ts";

// SANDBOX_RUNNER_ISOLATION: the default, the refusal of unknown values, gvisor only on a daemon with runsc and only
// for boxes that show gVisor from inside, the fail-closed refusal of microvm (mutant M13: never a fallback to
// "container"), the daemon's seccomp, the workspace root's own bounded mount and the doctor's report.

const bounded: WorkspaceMount = { mountOk: true, quotaBacked: true };
const host = (present: boolean, mount: WorkspaceMount = bounded): HostProbe => ({ kvm: () => Promise.resolve(present), workspace: () => Promise.resolve(mount) });
const request = { conversation: { agentId: "a", roomId: "r", threadId: "t" }, command: "true", files: false as const };
const capable = { docker: true, runsc: true, kvm: true, seccomp: true };

describe("SANDBOX_RUNNER_ISOLATION", () => {
  it("defaults to container and accepts the three levels", () => {
    expect(parseIsolation(undefined)).toBe("container");
    expect(parseIsolation(" ")).toBe("container");
    for (const level of ["container", "gvisor", "microvm"]) expect(parseIsolation(level)).toBe(level);
  });

  it("refuses any other value without repeating it", () => {
    const thrown = (() => { try { parseIsolation("synthetic-unsafe-value"); } catch (error) { return error; } })();
    expect(thrown).toBeInstanceOf(SettingError);
    expect((thrown as SettingError).message).toBe("setting-invalid: SANDBOX_RUNNER_ISOLATION");
    expect((thrown as SettingError).settings).toEqual(["SANDBOX_RUNNER_ISOLATION"]);
  });
});

describe("assertIsolationAvailable (M13)", () => {
  it("refuses microvm even on a host with /dev/kvm without asking the host, and gvisor without runsc", async () => {
    let asked = 0;
    const probe = () => { asked++; return Promise.resolve(capable); };
    await expect(assertIsolationAvailable("microvm", probe)).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(asked).toBe(0);
    for (const level of ["container", "gvisor"] as const) await expect(assertIsolationAvailable(level, probe)).resolves.toBeUndefined();
    await expect(assertIsolationAvailable("gvisor", () => Promise.resolve({ ...capable, runsc: false }))).rejects.toMatchObject({ reason: "isolation-unavailable" });
  });

  it("never starts a container for microvm, whatever the host offers", async () => {
    const docker = new FakeDocker();
    docker.runtimes = ["runc", "runsc"];
    const driver = new BoxDriver({ config: testConfig({ SANDBOX_RUNNER_ISOLATION: "microvm" }), image: { ref: testImage, id: testImage, inheritedEnvKeys: [] }, docker });
    await expect(driver.exec(request)).rejects.toEqual(new RunnerError("isolation-unavailable"));
    expect(docker.calls).toEqual([]);
  });

  it("refuses a box whose runtime only carries the name, and every command after it until a probe box matches", async () => {
    const docker = new FakeDocker();
    docker.runtimes = ["runc", "runsc"];
    docker.behaviour = { exitCode: 0, hang: false, stdout: "synthetic out", stderr: "" };
    const driver = new BoxDriver({ config: testConfig({ SANDBOX_RUNNER_ISOLATION: "gvisor" }), image: { ref: testImage, id: testImage, inheritedEnvKeys: [] }, docker });
    await driver.verifyRuntime();
    expect(docker.created[0]?.HostConfig.Runtime).toBe("runsc");
    docker.runtimeMatches = false;
    await expect(driver.exec(request)).rejects.toEqual(new RunnerError("isolation-unavailable"));
    await expect(driver.verifyRuntime()).rejects.toEqual(new RunnerError("isolation-unavailable"));
    expect(driver.runtimeFingerprintOk).toBe(false);
    const boxes = docker.created.length;
    await expect(driver.exec(request)).rejects.toEqual(new RunnerError("isolation-unavailable"));
    expect(docker.created).toHaveLength(boxes);
    expect(docker.boxes.size).toBe(0);
    docker.runtimeMatches = true;
    await driver.verifyRuntime();
    expect(await driver.exec(request)).toMatchObject({ exitCode: 0, stdout: "synthetic out", stderr: "" });
  });

  it("skips redundant per-exec docker.info probes for container isolation and preserves EACCES as auth", async () => {
    const docker = new FakeDocker();
    docker.failures.set("createContainer", Object.assign(new Error("connect EACCES"), { code: "EACCES" }));
    const driver = new BoxDriver({ config: testConfig(), image: { ref: testImage, id: testImage, inheritedEnvKeys: [] }, docker });
    await expect(driver.exec(request)).rejects.toEqual(new RunnerError("auth"));
    expect(docker.calls).toEqual(["createContainer"]);
  });

  it("reports an unreachable daemon as a transport failure and one without seccomp as unavailable", async () => {
    const docker = new FakeDocker();
    docker.reachable = false;
    await expect(assertIsolationAvailable("container", () => probeHost(docker, host(false)))).rejects.toMatchObject({ reason: "transport" });
    for (const options of [[], ["name=apparmor"], ["name=seccomp,profile=unconfined"]]) {
      const plain = new FakeDocker();
      plain.securityOptions = options;
      await expect(assertIsolationAvailable("container", () => probeHost(plain, host(false)))).rejects.toMatchObject({ reason: "isolation-unavailable" });
    }
  });

  it("reads seccomp from Docker's security options", () => {
    expect(seccompEnforced(["name=apparmor", "name=seccomp,profile=builtin"])).toBe(true);
    expect(seccompEnforced(["name=seccomp,profile=/etc/docker/seccomp.json"])).toBe(true);
    expect(seccompEnforced(["name=seccomp,profile=unconfined"])).toBe(false);
    expect(seccompEnforced(["name=rootless"])).toBe(false);
  });
});

describe("workspace mount", () => {
  const line = (id: number, device: string, point: string, type: string, source: string, superOptions = "rw", mountRoot = "/") =>
    `${String(id)} 1 ${device} ${mountRoot} ${point} rw,relatime shared:1 - ${type} ${source} ${superOptions}`;
  const table = (...extra: string[]) => [
    line(20, "253:0", "/", "overlay", "overlay"),
    line(21, "8:1", "/etc/hosts", "ext4", "/dev/sda1"),
    line(22, "8:1", "/etc/resolv.conf", "ext4", "/dev/sda1"),
    ...extra,
  ].join("\n");

  it("accepts a sized tmpfs, a quota mount or a dedicated block device mounted at its root", () => {
    expect(workspaceMount(table(line(30, "0:50", "/srv/ws", "tmpfs", "tmpfs", "rw,size=1048576k")), "/srv/ws")).toEqual(bounded);
    expect(workspaceMount(table(line(30, "8:17", "/srv/ws", "xfs", "/dev/sdb1", "rw,prjquota")), "/srv/ws/agent-1")).toEqual(bounded);
    expect(workspaceMount(table(line(30, "8:17", "/srv/ws", "xfs", "/dev/sdb1", "rw,prjquota", "/sub")), "/srv/ws")).toEqual(bounded);
    expect(workspaceMount(table(line(30, "8:17", "/srv/ws", "xfs", "/dev/sdb1", "rw,pquota", "/sub")), "/srv/ws")).toEqual(bounded);
    expect(workspaceMount(table(line(30, "8:33", "/srv", "ext4", "/dev/sdc1", "rw", "/")), "/srv/ws")).toEqual(bounded);
    expect(workspaceMount(table(line(30, "8:33", "/srv/work\\040space", "ext4", "/dev/sdc1", "rw", "/")), "/srv/work space")).toEqual(bounded);
  });

  it("refuses the root filesystem, Docker's data root, a subdirectory bind of a block device and an unsized tmpfs", () => {
    expect(workspaceMount(table(), "/srv/ws")).toEqual({ mountOk: false, quotaBacked: false });
    expect(workspaceMount(table(line(30, "8:1", "/srv/ws", "ext4", "/dev/sda1")), "/srv/ws")).toEqual({ mountOk: false, quotaBacked: false });
    expect(workspaceMount(table(line(30, "253:0", "/srv/ws", "overlay", "overlay")), "/srv/ws")).toEqual({ mountOk: false, quotaBacked: false });
    expect(workspaceMount(table(line(30, "0:51", "/srv/ws", "tmpfs", "tmpfs", "rw")), "/srv/ws")).toEqual({ mountOk: true, quotaBacked: false });
    expect(workspaceMount(table(line(30, "0:52", "/srv/ws", "fuse.sshfs", "remote:/x")), "/srv/ws")).toEqual({ mountOk: true, quotaBacked: false });
    // Containerized overlay with /var/lib/docker on /dev/sdb1 (8:17) and a plain host-root subdir bind (/srv/ws on /dev/sda1).
    const separateDocker = (superOptions: string) => [
      line(20, "253:0", "/", "overlay", "overlay"),
      line(21, "8:17", "/etc/hosts", "ext4", "/dev/sdb1", "rw", "/containers/c1/hosts"),
      line(22, "8:17", "/etc/resolv.conf", "ext4", "/dev/sdb1", "rw", "/containers/c1/resolv.conf"),
      line(30, "8:1", "/srv/ws", "ext4", "/dev/sda1", superOptions, "/srv/ws"),
    ].join("\n");
    for (const opts of ["rw", "rw,usrquota", "rw,grpquota", "rw,quota", "rw,usrjquota=aquota.user"]) {
      expect(workspaceMount(separateDocker(opts), "/srv/ws")).toEqual({ mountOk: true, quotaBacked: false });
    }
    // A mount at /srv/wsx does not hold /srv/ws.
    expect(workspaceMount(table(line(30, "0:50", "/srv/wsx", "tmpfs", "tmpfs", "rw,size=1k")), "/srv/ws").mountOk).toBe(false);
    expect(workspaceMount("", "/srv/ws")).toEqual({ mountOk: false, quotaBacked: false });
  });
});

describe("runDoctor", () => {
  it("reports a ready container host", async () => {
    expect(await runDoctor({ isolation: "container" }, new FakeDocker(), host(false))).toEqual({
      isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true,
      diagnosis: "Container isolation is selected and Docker answers with seccomp enforced: boxes run as hardened containers with no network.",
    });
  });

  it("reports gvisor ready only with runsc and a probe box that showed gVisor, and explains microvm", async () => {
    const docker = new FakeDocker();
    expect(await runDoctor({ isolation: "gvisor" }, docker, host(false), () => Promise.resolve(true))).toMatchObject({ runsc: false, ready: false, reason: "isolation-unavailable", diagnosis: "gVisor isolation is selected, but the Docker daemon has no runsc runtime, so the runner refuses to start boxes rather than run them as plain containers." });
    docker.runtimes = ["runc", "runsc"];
    expect(await runDoctor({ isolation: "gvisor" }, docker, host(false), () => Promise.resolve(true))).toMatchObject({ runsc: true, runtimeFingerprintOk: true, ready: true });
    const spoofed = await runDoctor({ isolation: "gvisor" }, docker, host(false), () => Promise.resolve(false));
    expect(spoofed).toMatchObject({ runtimeFingerprintOk: false, ready: false, reason: "isolation-unavailable" });
    expect(spoofed.diagnosis).toContain("a probe box did not show that runtime from inside");
    const microvm = await runDoctor({ isolation: "microvm" }, new FakeDocker(), host(false));
    expect(microvm).toMatchObject({ kvm: false, ready: false, reason: "isolation-unavailable" });
    expect(microvm.diagnosis).toContain("/dev/kvm is absent on this host");
  });

  it("explains a daemon that does not answer or does not enforce seccomp", async () => {
    const docker = new FakeDocker();
    docker.reachable = false;
    expect(await runDoctor({ isolation: "container" }, docker, host(true))).toMatchObject({ docker: false, kvm: true, ready: false, reason: "transport", diagnosis: "Container isolation is selected, but the Docker daemon did not answer, so the runner cannot start boxes." });
    const plain = new FakeDocker();
    plain.securityOptions = ["name=seccomp,profile=unconfined"];
    expect(await runDoctor({ isolation: "container" }, plain, host(false))).toMatchObject({ seccomp: false, ready: false, reason: "isolation-unavailable" });
  });

  it("refuses a workspace root without its own bounded mount unless a test host opted out", async () => {
    const unbounded = host(false, { mountOk: true, quotaBacked: false });
    const refused = await runDoctor({ isolation: "container", workspaceRoot: "/srv/ws" }, new FakeDocker(), unbounded);
    expect(refused).toMatchObject({ workspaceMountOk: true, workspaceQuotaBacked: false, ready: false, reason: "isolation-unavailable" });
    expect(refused.diagnosis).toContain("not on its own size-bounded or quota-backed mount");
    expect(await runDoctor({ isolation: "container", workspaceRoot: "/srv/ws", allowUnboundedWorkspace: true }, new FakeDocker(), unbounded)).toMatchObject({ ready: true });
    expect(await runDoctor({ isolation: "container", workspaceRoot: "/srv/ws" }, new FakeDocker(), host(false))).toMatchObject({ workspaceMountOk: true, workspaceQuotaBacked: true, ready: true });
  });

  it("reports online browser isolation in diagnosis without claiming runsc alone proves readiness", async () => {
    const blocked = await runDoctor({ isolation: "container", browser: { onlineIsolation: "gvisor" } }, new FakeDocker(), host(false));
    expect(blocked).toMatchObject({ ready: true, runsc: false });
    expect(blocked.diagnosis).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=gvisor");
    expect(blocked.diagnosis).toContain("online-isolation");
    expect(blocked.diagnosis).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container");
    expect(browserOnlineIsolationState({ ...blocked, browserOnlineIsolation: "gvisor" })).toBe("online-isolation");

    const optIn = await runDoctor({ isolation: "container", browser: { onlineIsolation: "container" } }, new FakeDocker(), host(false));
    expect(optIn).toMatchObject({ ready: true, runsc: false });
    expect(optIn.diagnosis).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container");
    expect(optIn.diagnosis).toContain("does not require runsc");
    expect(browserOnlineIsolationState({ ...optIn, browserOnlineIsolation: "container" })).toBe("container-opt-in");

    const withRunsc = new FakeDocker();
    withRunsc.runtimes = ["runc", "runsc"];
    const unprobed = await runDoctor({ isolation: "container", browser: { onlineIsolation: "gvisor" } }, withRunsc, host(false));
    expect(unprobed).toMatchObject({ ready: true, runsc: true });
    expect(unprobed.diagnosis).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=gvisor");
    expect(unprobed.diagnosis).toContain("does not alone prove online browser readiness");
    expect(browserOnlineIsolationState({ ...unprobed, browserOnlineIsolation: "gvisor" })).toBe("gvisor");

    const gvisorWithOptIn = await runDoctor({ isolation: "gvisor", browser: { onlineIsolation: "container" } }, withRunsc, host(false), () => Promise.resolve(true));
    expect(gvisorWithOptIn).toMatchObject({ ready: true, runsc: true });
    expect(gvisorWithOptIn.diagnosis).toContain("runner isolation is gvisor");
    expect(gvisorWithOptIn.diagnosis).toContain("SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container");

    const unreachable = new FakeDocker();
    unreachable.reachable = false;
    const down = await runDoctor({ isolation: "container", browser: { onlineIsolation: "gvisor" } }, unreachable, host(false));
    expect(browserOnlineIsolationState({ ...down, browserOnlineIsolation: "gvisor" })).toBe("unknown");
  });
});
