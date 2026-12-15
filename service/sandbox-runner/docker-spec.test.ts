import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { admitImage, internetCeiling } from "./admission.ts";
import {
  assertHardened, boxEnv, buildSpec, type BoxInput, type BoxMounts, configHash, configLabel, conversationHash, conversationLabel, instanceLabel, ownerLabel,
  assertHardenedOnline, egressOwnerLabel, type EgressPlan, egressSpec, holdFrame, holdScript, type OnlinePlace, onlineBoxSpec,
} from "./docker-spec.ts";
import { boxEntrypoint } from "./fingerprint.ts";
import { FakeDocker, testConfig, testImage } from "./test/fake-docker.ts";

// The box's container spec, its settings and the admission of its image. All values are synthetic.

const config = testConfig();
const conversation = { agentId: "agent-synthetic", roomId: "room-synthetic", threadId: "thread-synthetic" };
const key = Buffer.alloc(32, 7);
const mounts: BoxMounts = { thread: "/srv/ws/a/r/t", room: "/srv/ws/a/r/_room" };
const input = (overrides: Partial<BoxInput> = {}): BoxInput => ({
  image: testImage, imageId: testImage, isolation: "container", uid: 1000, gid: 1000, inheritedEnvKeys: ["PATH", "SYNTHETIC_TOKEN"],
  command: "ls -la", cwd: "/workspace", mounts,
  limits: config.limits, owner: config.owner, instance: "0123456789abcdef01234567", conversation: conversationHash(key, conversation), ...overrides,
});

describe("buildSpec", () => {
  it("creates a box with no network, no privileges, a read-only root and a fixed non-root user", () => {
    const spec = buildSpec(input());
    expect(spec).toMatchObject({ Image: testImage, User: "1000:1000", Entrypoint: boxEntrypoint("container"), Cmd: ["ls -la"], NetworkDisabled: true, Tty: false });
    expect(spec.HostConfig).toMatchObject({
      NetworkMode: "none", Privileged: false, CapDrop: ["ALL"], CapAdd: [], SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true, Init: true, UTSMode: "", Devices: [], Sysctls: {}, ExtraHosts: [], Dns: [], PortBindings: {},
      PublishAllPorts: false, GroupAdd: [], Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,mode=1777,size=67108864,nr_inodes=4096" },
      NanoCpus: 1e9, Memory: 512 * 1024 * 1024, MemorySwap: 512 * 1024 * 1024, PidsLimit: 128,
    });
    expect(spec.HostConfig.Ulimits).toEqual(expect.arrayContaining([{ Name: "nofile", Soft: 256, Hard: 256 }, { Name: "fsize", Soft: 256 * 1024 * 1024, Hard: 256 * 1024 * 1024 }]));
    expect(() => { assertHardened(spec, testImage, mounts); }).not.toThrow();
  });

  it("starts from the fixed environment and unsets every inherited key and the daemon's HOSTNAME", () => {
    const env = buildSpec(input()).Env;
    expect(env).toEqual([...boxEnv, "SYNTHETIC_TOKEN", "HOSTNAME"]);
    expect(env.join("\n")).not.toMatch(/SYNTHETIC_TOKEN=/);
  });

  it("mounts this conversation's folder read-write and the room's files read-only, or nothing without files", () => {
    expect(buildSpec(input()).HostConfig.Mounts).toEqual([
      { Type: "bind", Source: "/srv/ws/a/r/t", Target: "/workspace", ReadOnly: false },
      { Type: "bind", Source: "/srv/ws/a/r/_room", Target: "/workspace/_room", ReadOnly: true },
    ]);
    const bare = buildSpec(input({ mounts: undefined, cwd: "/tmp" }));
    expect(bare.HostConfig.Mounts).toEqual([]);
    expect(() => { assertHardened(bare, testImage); }).not.toThrow();
    const threadOnly = buildSpec(input({ mounts: { thread: mounts.thread } }));
    expect(threadOnly.HostConfig.Mounts).toEqual([{ Type: "bind", Source: "/srv/ws/a/r/t", Target: "/workspace", ReadOnly: false }]);
    expect(() => { assertHardened(threadOnly, testImage, { thread: mounts.thread }); }).not.toThrow();
    // Each spec holds only against the mounts the driver confined: no more, no fewer, no others.
    expect(() => { assertHardened(threadOnly, testImage, mounts); }).toThrow("spec-unsafe");
    expect(() => { assertHardened(buildSpec(input()), testImage, { thread: mounts.thread }); }).toThrow("spec-unsafe");
    expect(() => { assertHardened(buildSpec(input()), testImage); }).toThrow("spec-unsafe");
    expect(() => { assertHardened(buildSpec(input()), testImage, { ...mounts, thread: "/srv/ws/a/r/other" }); }).toThrow("spec-unsafe");
    // A browser box: one staged folder read-only at /stage, nothing of the workspace, starting in /tmp only.
    const stage = { stage: "/srv/ws/_browser/0123456789abcdef01234567" };
    const staged = buildSpec(input({ mounts: stage, cwd: "/tmp" }));
    expect(staged.HostConfig.Mounts).toEqual([{ Type: "bind", Source: stage.stage, Target: "/stage", ReadOnly: true }]);
    expect(() => { assertHardened(staged, testImage, stage); }).not.toThrow();
    expect(() => { assertHardened(staged, testImage, { thread: stage.stage }); }).toThrow("spec-unsafe");
    expect(() => { assertHardened(buildSpec(input({ mounts: stage })), testImage, stage); }).toThrow("spec-unsafe");
    staged.HostConfig.Mounts[0] = { ...staged.HostConfig.Mounts[0]!, ReadOnly: false };
    staged.Labels[configLabel] = configHash(staged, testImage);
    expect(() => { assertHardened(staged, testImage, stage); }).toThrow("spec-unsafe");
  });

  it("runs a gvisor box on runsc only, with the gVisor check, and refuses microvm", () => {
    const gvisor = buildSpec(input({ isolation: "gvisor" }));
    expect(gvisor.HostConfig.Runtime).toBe("runsc");
    expect(gvisor.Entrypoint).toEqual(boxEntrypoint("gvisor"));
    expect(() => { assertHardened(gvisor, testImage, mounts, "gvisor"); }).not.toThrow();
    expect("Runtime" in buildSpec(input()).HostConfig).toBe(false);
    // A spec is checked against the runner's level, never against what the spec itself asks for.
    expect(() => { assertHardened(gvisor, testImage, mounts, "container"); }).toThrow("spec-unsafe");
    expect(() => { assertHardened(buildSpec(input()), testImage, mounts, "gvisor"); }).toThrow("spec-unsafe");
    const runc = buildSpec(input({ isolation: "gvisor" }));
    (runc.HostConfig as { Runtime?: string }).Runtime = "runc";
    runc.Labels[configLabel] = configHash(runc, testImage);
    expect(() => { assertHardened(runc, testImage, mounts, "gvisor"); }).toThrow("spec-unsafe");
    const weakCheck = buildSpec(input({ isolation: "gvisor" }));
    weakCheck.Entrypoint = boxEntrypoint("container");
    weakCheck.Labels[configLabel] = configHash(weakCheck, testImage);
    expect(() => { assertHardened(weakCheck, testImage, mounts, "gvisor"); }).toThrow("spec-unsafe");
    expect(() => buildSpec(input({ isolation: "microvm" }))).toThrow("box-isolation-refused");
  });

  it("refuses user or group 0", () => {
    expect(() => buildSpec(input({ uid: 0 }))).toThrow("box-user-refused");
    expect(() => buildSpec(input({ gid: 0 }))).toThrow("box-user-refused");
  });

  it("labels the box with its owner, a keyed conversation hash and a config hash, never the raw ids", () => {
    const spec = buildSpec(input());
    expect(Object.keys(spec.Labels).sort()).toEqual([configLabel, conversationLabel, instanceLabel, ownerLabel].sort());
    expect(JSON.stringify(spec.Labels)).not.toMatch(/synthetic/);
    expect(spec.Labels[conversationLabel]).not.toBe(conversationHash(Buffer.alloc(32, 8), conversation));
    expect(buildSpec(input()).Labels[configLabel]).toBe(spec.Labels[configLabel]);
    expect(buildSpec(input({ imageId: `sha256:${"b".repeat(64)}` })).Labels[configLabel]).not.toBe(spec.Labels[configLabel]);
    expect(buildSpec(input({ command: "pwd" })).Labels[configLabel]).not.toBe(spec.Labels[configLabel]);
  });

  it("refuses a spec with any hardening field weakened, even with a recomputed config hash", () => {
    const weakened: ((spec: ReturnType<typeof buildSpec>) => void)[] = [
      (spec) => { (spec.HostConfig as { NetworkMode: string }).NetworkMode = "bridge"; },
      (spec) => { (spec.HostConfig as { Privileged: boolean }).Privileged = true; },
      (spec) => { (spec.HostConfig as { UTSMode: string }).UTSMode = "host"; },
      (spec) => { spec.HostConfig.CapAdd.push("SYS_ADMIN"); },
      (spec) => { spec.Env.push("SYNTHETIC_TOKEN=leaked"); },
      (spec) => { spec.HostConfig.Mounts[1] = { ...spec.HostConfig.Mounts[1]!, ReadOnly: false }; },
      (spec) => { spec.HostConfig.MemorySwap = spec.HostConfig.Memory * 2; },
      (spec) => { spec.HostConfig.Tmpfs["/tmp"] = "rw,size=1"; },
      (spec) => { spec.HostConfig.Tmpfs["/tmp"] = "rw,noexec,nosuid,nodev,mode=1777"; },
      (spec) => { spec.Healthcheck = { Test: ["CMD", "true"] }; },
      (spec) => { spec.HostConfig.Ulimits = spec.HostConfig.Ulimits.map((u) => u.Name === "core" ? { ...u, Hard: 1024 } : u); },
      (spec) => { spec.HostConfig.Ulimits = spec.HostConfig.Ulimits.map((u) => u.Name === "nofile" ? { ...u, Soft: u.Hard + 1 } : u); },
      (spec) => { (spec.HostConfig as unknown as Record<string, unknown>)["Binds"] = ["/:/host"]; },
      (spec) => { (spec as unknown as Record<string, unknown>)["Volumes"] = { "/x": {} }; },
      (spec) => { spec.User = "0:0"; },
      (spec) => { spec.Image = "busybox:latest"; },
      (spec) => { (spec.HostConfig.Mounts[0] as unknown as Record<string, unknown>)["BindOptions"] = { Propagation: "rshared" }; },
      (spec) => { (spec.HostConfig.Mounts[1] as unknown as Record<string, unknown>)["Type"] = "volume"; },
      (spec) => { spec.HostConfig.Mounts[0] = { ...spec.HostConfig.Mounts[0]!, Source: "/" }; },
      (spec) => { spec.HostConfig.Mounts.push({ Type: "bind", Source: "/var/run/docker.sock", Target: "/workspace/d", ReadOnly: true }); },
      (spec) => { spec.HostConfig.Ulimits.push({ Name: "memlock", Soft: 1, Hard: 1 }); },
      (spec) => { spec.HostConfig.Ulimits = spec.HostConfig.Ulimits.filter((u) => u.Name !== "core"); },
      (spec) => { spec.HostConfig.Tmpfs["/tmp"] = `${spec.HostConfig.Tmpfs["/tmp"] ?? ""},exec`; },
      (spec) => { spec.HostConfig.Tmpfs["/tmp"] = (spec.HostConfig.Tmpfs["/tmp"] ?? "").replace("noexec", "exec"); },
      (spec) => { spec.HostConfig.Tmpfs["/run"] = "rw"; },
      (spec) => { spec.Entrypoint = ["/bin/sh", "-c"]; },
      (spec) => { (spec.HostConfig as { Runtime?: string }).Runtime = "runsc"; },
      (spec) => { spec.Hostname = "host"; },
      (spec) => { spec.WorkingDir = "/etc"; },
      (spec) => { spec.WorkingDir = "/workspace/../etc"; },
      (spec) => { spec.Cmd = ["ls", "-la"]; },
      (spec) => { Reflect.deleteProperty(spec.Labels, instanceLabel); },
    ];
    for (const weaken of weakened) {
      const spec = buildSpec(input());
      weaken(spec);
      spec.Labels[configLabel] = configHash(spec, testImage);
      expect(() => { assertHardened(spec, testImage, mounts); }).toThrow("spec-unsafe");
    }
    const roomCwd = buildSpec(input({ mounts: { thread: mounts.thread }, cwd: "/workspace/_room" }));
    expect(() => { assertHardened(roomCwd, testImage, { thread: mounts.thread }); }).toThrow("spec-unsafe");
    const tampered = buildSpec(input());
    tampered.Cmd = ["rm -rf /workspace"];
    expect(() => { assertHardened(tampered, testImage, mounts); }).toThrow("spec-unsafe");
  });
});

describe("runner settings and image admission", () => {
  it("refuses user or group 0, bad listen targets and a tag that is not a digest, naming only the setting", () => {
    const invalidSettings: [string, string][] = [
      ["SANDBOX_RUNNER_UID", "0"], ["SANDBOX_RUNNER_GID", "0"], ["SANDBOX_RUNNER_IMAGE", "busybox:latest"],
      ["SANDBOX_RUNNER_CPUS", "lots"], ["SANDBOX_RUNNER_LISTEN", "127.0.0.1:0"], ["SANDBOX_RUNNER_LISTEN", "127.0.0.1:70000"],
      ["SANDBOX_RUNNER_LISTEN", "999.0.0.1:8080"], ["SANDBOX_RUNNER_LISTEN", "unix:/tmp/../bad.sock"], ["SANDBOX_RUNNER_LISTEN", "unix:/tmp/a\0b.sock"],
      ["SANDBOX_RUNNER_LISTEN", "0.0.0.0:8080"], ["SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE", "yes"], ["SANDBOX_RUNNER_INTERNET_CEILING", "open"],
    ];
    for (const [name, value] of invalidSettings) {
      expect(() => testConfig({ [name]: value })).toThrow(`setting-invalid: ${name}`);
    }
    expect(testConfig({ SANDBOX_RUNNER_LISTEN: "127.0.0.1:8080" }).listen).toBe("127.0.0.1:8080");
    expect(internetCeiling({})).toBe("none");
    for (const mode of ["allow-list", "full"]) {
      const env = { SANDBOX_RUNNER_INTERNET_CEILING: mode };
      expect(internetCeiling(env)).toBe(mode);
      // Kubernetes takes the same ceiling since its egress plane (ADR 0081 section 11 amendment).
      expect(internetCeiling({ ...env, SANDBOX_RUNNER_DRIVER: "k8s" })).toBe(mode);
    }
    expect(() => testConfig({ SANDBOX_RUNNER_INTERNET_CEILING: "open" })).toThrow("setting-invalid: SANDBOX_RUNNER_INTERNET_CEILING");
  });

  it("admits a local image by id and keeps only the inherited keys the box must unset", async () => {
    const docker = new FakeDocker();
    expect(await admitImage(testImage, docker)).toEqual({ ref: testImage, id: testImage, inheritedEnvKeys: ["SYNTHETIC_TOKEN"] });
    expect(docker.calls).toEqual(["inspectImage"]);
  });

  it("refuses an image that is not on the host, declares volumes or exceeds the env key cap", async () => {
    const docker = new FakeDocker();
    await expect(admitImage(`sha256:${"c".repeat(64)}`, docker)).rejects.toThrow("image-missing: SANDBOX_RUNNER_IMAGE");
    docker.images.set(testImage, { id: testImage, envKeys: [], volumes: 1 });
    await expect(admitImage(testImage, docker)).rejects.toThrow("image-refused: SANDBOX_RUNNER_IMAGE");
    docker.images.set(testImage, { id: testImage, envKeys: Array.from({ length: 257 }, (_, i) => `K_${String(i)}`), volumes: 0 });
    await expect(admitImage(testImage, docker)).rejects.toThrow("image-refused: SANDBOX_RUNNER_IMAGE");
  });
});

describe("assertHardenedOnline (ADR 0081 T3)", () => {
  const place: OnlinePlace = { network: "ac-net-synthetic-0a0b0c0d", proxyIp: "10.250.0.2", memberIp: "10.250.0.3", labels: { [egressOwnerLabel]: config.owner } };
  const thread = { thread: mounts.thread };
  const online = () => onlineBoxSpec(buildSpec(input({ mounts: thread })), testImage, place);
  const expected = { kind: "box", imageId: testImage, mounts: thread, isolation: "container", place } as const;

  it("passes an online box on its own network and refuses each of the ways it could reach further", () => {
    expect(() => { assertHardenedOnline(online(), expected); }).not.toThrow();
    const widened: ((spec: ReturnType<typeof online>) => void)[] = [
      (spec) => { spec.NetworkingConfig!.EndpointsConfig["agent-core-egress-upstream"] = {}; },
      (spec) => { (spec.HostConfig as unknown as { Dns: string[] }).Dns = ["9.9.9.9"]; },
      (spec) => { (spec.HostConfig as unknown as { ExtraHosts: string[] }).ExtraHosts = ["host.docker.internal:host-gateway"]; },
      (spec) => { (spec.HostConfig as unknown as { PortBindings: object }).PortBindings = { "3128/tcp": [{ HostPort: "3128" }] }; },
      (spec) => { spec.Env.push("ALL_PROXY=http://10.250.0.2:3128"); },
      (spec) => { spec.HostConfig.Mounts.push({ Type: "bind", Source: "/srv/ws/a/r/_room", Target: "/workspace/_room", ReadOnly: true }); },
      (spec) => { spec.HostConfig.Sysctls = {}; },
      (spec) => { spec.HostConfig.NetworkMode = "none"; },
      (spec) => { spec.Cmd = ["ls -la"]; },
    ];
    for (const widen of widened) {
      const spec = online();
      widen(spec);
      spec.Labels[configLabel] = configHash(spec, testImage);
      expect(() => { assertHardenedOnline(spec, expected); }).toThrow("spec-unsafe");
    }
    expect(() => { assertHardenedOnline(online(), { ...expected, mounts }); }).toThrow("spec-unsafe");
  });

  it("runs the held command only from a whole frame: a cut frame, or none, runs nothing of it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hold-"));
    const run = (input: string) => spawnSync("/bin/sh", ["-c", holdScript], { cwd: dir, input }).status;
    const frame = holdFrame("touch marker");
    expect([frame.slice(0, -1), frame.slice(0, 40), frame.slice(0, 33), frame.slice(0, 20), ""].map(run)).toEqual([125, 125, 125, 125, 125]);
    expect(readdirSync(dir)).toEqual([]);
    expect([run(frame), readdirSync(dir)]).toEqual([0, ["marker"]]);
    await rm(dir, { recursive: true });
  });

  it("passes the egress container only with restart policy no, no search domain and its own limits", () => {
    const plan: EgressPlan = {
      image: testImage, imageId: testImage, inheritedEnvKeys: [], upstream: "agent-core-egress-upstream", argument: "{}", owner: config.owner,
      instance: "synthetic-incarnation-0001", limits: config.limits, labels: { [egressOwnerLabel]: config.owner },
    };
    const spec = egressSpec(plan);
    expect(() => { assertHardenedOnline(spec, { kind: "egress", plan }); }).not.toThrow();
    expect(spec.Labels[ownerLabel]).toBeUndefined();
    // D1638: 16 tunnels' four sockets each, C3's 32 unopened ones and 64 spare, whatever the boxes' limits are.
    expect([spec.HostConfig.DnsSearch, spec.HostConfig.Memory, spec.HostConfig.PidsLimit, spec.HostConfig.Ulimits.find((one) => one.Name === "nofile")])
      .toEqual([["."], 256 * 1024 * 1024, 128, { Name: "nofile", Soft: 160, Hard: 160 }]);
    for (const name of ["always", "unless-stopped", "on-failure"]) {
      const restarting = egressSpec(plan);
      (restarting.HostConfig as unknown as { RestartPolicy: { Name: string } }).RestartPolicy = { Name: name };
      expect(() => { assertHardenedOnline(restarting, { kind: "egress", plan }); }).toThrow("spec-unsafe");
    }
  });
});
