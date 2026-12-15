import Docker from "dockerode";
import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { admitImage, readRunnerConfig } from "./admission.ts";
import { admitBrowser, browserRenderer } from "./browser.ts";
import { DockerodeTransport } from "./docker-http.ts";
import { ownerLabel } from "./docker-spec.ts";
import { BoxDriver } from "./driver.ts";
import { gvisorProcVersion } from "./fingerprint.ts";
import { deriveRequestKey, deriveResponseKey, maxPngBytes, viewportPng } from "./protocol.ts";
import { rpcClient } from "./rpc-client.ts";
import { startRunner } from "./start.ts";

// The runner against a real Docker daemon, on a disposable test machine only. It needs
// SANDBOX_RUNNER_TEST_DOCKER_SOCKET, SANDBOX_RUNNER_TEST_IMAGE (a local image id or digest whose image sets a
// synthetic environment variable and no USER) and SANDBOX_RUNNER_TEST_WORK_DIR (a folder at the same path on the
// Docker host). Without them it is skipped; the gate's container has no daemon. The test machine's work folder is on
// its root filesystem, so every start here opts out of the bounded-mount check, as only a test host may. With
// SANDBOX_RUNNER_TEST_BROWSER_IMAGE (browser.Dockerfile, built there) every runner here also starts its browser, and
// the browser case runs; it leaves its offline screenshot in the work folder for the proof.
//
// The gVisor leg needs SANDBOX_RUNNER_TEST_RUNSC and SANDBOX_RUNNER_TEST_BOX_IMAGE (an image built from
// deploy/engine/box.Dockerfile). With SANDBOX_RUNNER_TEST_RUNSC=real the daemon's `runsc` runtime is gVisor; with
// `spoofed` the test machine has registered runc's binary under the name `runsc`, and every box must be refused.

const socket = process.env["SANDBOX_RUNNER_TEST_DOCKER_SOCKET"] ?? "";
const image = process.env["SANDBOX_RUNNER_TEST_IMAGE"] ?? "";
const work = process.env["SANDBOX_RUNNER_TEST_WORK_DIR"] ?? "";
const browserImage = process.env["SANDBOX_RUNNER_TEST_BROWSER_IMAGE"] ?? "";
const uid = String(process.getuid?.() ?? 0);
const gid = String(process.getgid?.() ?? 0);
const secret = "synthetic-runner-secret-0123456789abcdef";
const keysOf = (value: string) => ({ requestKey: deriveRequestKey(value), responseKey: deriveResponseKey(value) });
const runsc = process.env["SANDBOX_RUNNER_TEST_RUNSC"] ?? "";
const boxImage = process.env["SANDBOX_RUNNER_TEST_BOX_IMAGE"] ?? "";
const made: string[] = [];
afterAll(async () => { for (const dir of made) await rm(dir, { recursive: true, force: true }); });

const probe = [
  "id -u", "id -g", "echo net=$(ls /sys/class/net | tr '\\n' ' ')",
  "wget -q -T 3 -O /dev/null http://1.1.1.1/ 2>&1; echo wget=$?",
  "touch /etc/probe 2>&1; echo rootfs=$?",
  "grep ' /tmp ' /proc/mounts",
  "cp /bin/true /tmp/t 2>&1 && /tmp/t 2>&1; echo tmpexec=$?",
  "grep -E '^(CapEff|CapBnd|NoNewPrivs|Seccomp):' /proc/self/status",
  "echo hi > /workspace/out.txt; echo workspace=$?",
  "(echo x > /workspace/_room/new) 2>&1; echo roomwrite=$?",
  "ln /workspace/_room/doc.md /workspace/link.md 2>&1; echo hardlink=$?",
  "echo env=$(tr '\\0' '\\n' < /proc/1/environ | cut -d= -f1 | sort | tr '\\n' ' ')",
].join("; ");

/**
 * A page that covers the viewport with random pixels, a PNG of megabytes, once `fetch` reaches an address on the
 * internet; offline it only writes what failed. The control paints the pixels whatever happens.
 */
const fetchPage = (control: boolean) => `<!doctype html><body style="font:32px sans-serif;margin:40px"><h1>Synthetic offline check</h1><p id=s>fetch pending</p><canvas id=c width=1280 height=800 style="position:fixed;left:0;top:0"></canvas><script>
const paint = () => { const x = document.getElementById("c").getContext("2d"), d = x.createImageData(1280, 800); for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 === 3 ? 255 : Math.random() * 256; x.putImageData(d, 0, 0); };
${control ? "paint();" : `fetch("http://1.1.1.1/", { mode: "no-cors" }).then(paint, (e) => { document.getElementById("s").textContent = "fetch failed: " + e.message; });`}
</script>`;

describe.skipIf(socket === "" || image === "" || work === "")("the runner on a real Docker daemon", () => {
  const raw = new Docker({ socketPath: socket });
  const effective: Record<string, unknown>[] = [];
  const ids: string[] = [];
  const owned = () => raw.listContainers({ all: true, filters: JSON.stringify({ label: [`${ownerLabel}=sandbox-runner`] }) });

  afterAll(async () => {
    const targets = new Set(ids);
    for (const box of await owned().catch(() => [])) targets.add(box.Id);
    for (const id of targets) await raw.getContainer(id).remove({ force: true, v: true }).catch(() => undefined);
  });

  class Recording extends DockerodeTransport {
    override async startContainer(id: string) {
      ids.push(id);
      effective.push(await raw.getContainer(id).inspect() as unknown as Record<string, unknown>);
      await super.startContainer(id);
    }
  }

  async function setup() {
    const root = await mkdtemp(join(work, "ws-"));
    made.push(root);
    await mkdir(join(root, "agent-1", "room-1", "thread-1"), { recursive: true });
    await mkdir(join(root, "agent-1", "room-1", "_room"));
    await mkdir(join(root, "run"), { mode: 0o700 });
    await writeFile(join(root, "agent-1", "room-1", "_room", "doc.md"), "synthetic room file\n");
    await writeFile(join(root, "secret"), secret, { mode: 0o600 });
    const env = {
      SANDBOX_RUNNER_IMAGE: image, SANDBOX_RUNNER_UID: uid, SANDBOX_RUNNER_GID: gid, SANDBOX_RUNNER_DOCKER_SOCKET: socket,
      SANDBOX_RUNNER_WORKSPACE_ROOT: root, SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE: "true", SANDBOX_RUNNER_SECRET_FILE: join(root, "secret"),
      SANDBOX_RUNNER_LISTEN: `unix:${join(root, "run", "runner.sock")}`, SANDBOX_RUNNER_MAX_OUTPUT_BYTES: "4096",
      ...(browserImage === "" ? {} : { SANDBOX_RUNNER_BROWSER_IMAGE: browserImage }),
    };
    return { root, env };
  }

  it("runs a hardened box that cannot reach the network, write its root or the room, and leaves nothing behind", async () => {
    const saved = process.env["DOCKER_HOST"];
    process.env["DOCKER_HOST"] = "tcp://127.0.0.1:9";
    const docker = new Recording(socket);
    if (saved === undefined) delete process.env["DOCKER_HOST"]; else process.env["DOCKER_HOST"] = saved;
    const { root, env } = await setup();
    const config = readRunnerConfig(env);
    const admitted = await admitImage(image, docker);
    expect(admitted.inheritedEnvKeys).toContain("SYNTHETIC_TOKEN");
    const driver = new BoxDriver({ config, image: admitted, docker });
    const result = await driver.exec({ conversation: { agentId: "agent-1", roomId: "room-1", threadId: "thread-1" }, command: probe, files: { room: ["agent-1", "room-1"], thread: "thread-1" } });
    console.log(JSON.stringify({ probe: result }));
    const lines = result.stdout.split("\n");
    expect(lines.slice(0, 2)).toEqual([uid, gid]);
    expect(result.stdout).toContain("net=lo\n");
    expect(result.stdout).not.toContain("wget=0");
    expect(result.stdout).toMatch(/^touch: (?:cannot touch '\/etc\/probe'|\/etc\/probe): Read-only file system\nrootfs=1$/m);
    expect(lines.find((line) => line.includes(" /tmp "))).toMatch(/tmpfs \/tmp tmpfs rw,nosuid,nodev,noexec/);
    expect(result.stdout).not.toContain("tmpexec=0");
    expect(result.stdout).toMatch(/NoNewPrivs:\s+1/);
    expect(result.stdout).toMatch(/Seccomp:\s+2/);
    expect(result.stdout).toMatch(/CapEff:\s+0000000000000000/);
    expect(result.stdout).toMatch(/CapBnd:\s+0000000000000000/);
    expect(result.stdout).toContain("workspace=0");
    expect(result.stdout).toMatch(/Read-only file system\nroomwrite=[1-9]/);
    expect(result.stdout).toMatch(/Invalid cross-device link\nhardlink=1/);
    expect(result.stdout).toContain("env=HOME LANG LC_ALL NO_COLOR PATH TERM TMPDIR\n");
    const host = effective[0]?.["HostConfig"] as Record<string, unknown>;
    console.log(JSON.stringify({ effective: { HostConfig: host, User: (effective[0]?.["Config"] as Record<string, unknown>)["User"] } }));
    expect(host).toMatchObject({ NetworkMode: "none", Privileged: false, ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], Init: true, MemorySwap: host["Memory"], LogConfig: { Type: "none" } });
    expect(JSON.stringify(effective[0]?.["Config"])).not.toContain("synthetic-not-a-secret");
    // The empty mount point made for the room's files went with the box.
    await expect(lstat(join(root, "agent-1", "room-1", "thread-1", "_room"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(join(root, "agent-1", "room-1", "thread-1", "out.txt"))).uid).toBe(Number(uid));
    await expect(raw.getContainer(ids[0] ?? "").inspect()).rejects.toMatchObject({ statusCode: 404 });
  });

  it.skipIf(browserImage === "")("screenshots a staged page in a browser box with no network, mounting nothing of the workspace, and leaves nothing behind", async () => {
    const { root, env } = await setup();
    const docker = new Recording(socket);
    const config = readRunnerConfig({ ...env, SANDBOX_RUNNER_ISOLATION: runsc === "real" ? "gvisor" : "container" });
    const { render } = browserRenderer(new BoxDriver({ config, image: await admitImage(image, docker), browserImage: await admitBrowser(config, docker), docker }), config);
    const shot = async (control: boolean) => Buffer.from((await render({ conversation: { agentId: "a", roomId: "r", threadId: control ? "control" : "offline" }, kind: "html", page: Buffer.from(fetchPage(control)).toString("base64") })).png, "base64");
    const control = await shot(true);
    const offline = await shot(false);
    await writeFile(join(work, "browser-offline.png"), offline);
    console.log(JSON.stringify({ control: control.length, offline: offline.length, effective: effective.slice(-2).map((one) => one["HostConfig"]) }));
    expect([viewportPng(control), viewportPng(offline)]).toEqual([true, true]);
    // The pixels show in a screenshot when painted, and the offline page could not reach the internet to paint them.
    expect(control.length).toBeGreaterThan(1_000_000);
    expect(offline.length).toBeLessThan(200_000);
    for (const one of effective.slice(-2)) {
      if (runsc === "real") expect(one["HostConfig"]).toMatchObject({ Runtime: "runsc" });
      expect(one["HostConfig"]).toMatchObject({ NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], Mounts: [{ Type: "bind", Target: "/stage", ReadOnly: true }] });
    }
    expect(await readdir(join(root, "_browser"))).toEqual([]);
    for (const id of ids.slice(-2)) await expect(raw.getContainer(id).inspect()).rejects.toMatchObject({ statusCode: 404 });
  });

  it("mounts the thread folder alone when the room's files are out of reach", async () => {
    const { root, env } = await setup();
    const docker = new Recording(socket);
    const driver = new BoxDriver({ config: readRunnerConfig(env), image: await admitImage(image, docker), docker });
    const result = await driver.exec({
      conversation: { agentId: "agent-1", roomId: "room-1", threadId: "thread-only" }, command: "ls -A /workspace; grep -c ' /workspace' /proc/mounts",
      files: { room: ["agent-1", "room-1"], thread: "thread-1", includeRoom: false },
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "1\n" });
    await expect(lstat(join(root, "agent-1", "room-1", "thread-1", "_room"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("kills a box at its deadline, cuts a flood of output, and removes both", async () => {
    const { env } = await setup();
    const docker = new Recording(socket);
    const driver = new BoxDriver({ config: readRunnerConfig(env), image: await admitImage(image, docker), docker });
    const slow = await driver.exec({ conversation: { agentId: "a", roomId: "r", threadId: "slow" }, command: "echo started; sleep 60", files: false, timeoutSeconds: 2 });
    expect(slow).toMatchObject({ timedOut: true, exitCode: 137, stdout: "started\n" });
    const flood = await driver.exec({ conversation: { agentId: "a", roomId: "r", threadId: "flood" }, command: "yes synthetic | head -c 3000000; echo done >&2", files: false });
    expect(flood).toMatchObject({ exitCode: 0, truncated: true, stderr: "done\n" });
    expect(flood.stdout).toHaveLength(4096);
    console.log(JSON.stringify({ slow: { ...slow, stdout: slow.stdout.length }, flood: { ...flood, stdout: flood.stdout.length } }));
    for (const id of ids.slice(-2)) await expect(raw.getContainer(id).inspect()).rejects.toMatchObject({ statusCode: 404 });
    expect(await driver.reap()).toBe(0);
  });

  it("leaves a second runner process's running box alone", async () => {
    const { env } = await setup();
    const docker = new Recording(socket);
    const admitted = await admitImage(image, docker);
    const first = new BoxDriver({ config: readRunnerConfig(env), image: admitted, docker });
    const second = new BoxDriver({ config: readRunnerConfig(env), image: admitted, docker });
    const running = first.exec({ conversation: { agentId: "a", roomId: "r", threadId: "held" }, command: "sleep 3; echo held", files: false });
    await vi.waitFor(async () => { expect((await owned()).length).toBeGreaterThan(0); }, { timeout: 10_000 });
    expect(await second.reap()).toBe(0);
    expect(await running).toMatchObject({ exitCode: 0, stdout: "held\n" });
  });

  it("serves a signed exec and the doctor over its own socket, and cancels a box whose caller goes away", async () => {
    const { env } = await setup();
    const { server, driver } = await startRunner(env);
    try {
      const listen = env.SANDBOX_RUNNER_LISTEN;
      expect((await stat(listen.slice("unix:".length))).mode & 0o777).toBe(0o600);
      const client = rpcClient(listen, keysOf(secret), 30_000);
      expect(await client.doctor()).toMatchObject({ isolation: "container", docker: true, seccomp: true, ready: true, browser: browserImage !== "" });
      if (browserImage !== "") {
        const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='200' height='100'><text x='10' y='50'>synthetic</text></svg>").toString("base64");
        const shot = await rpcClient(listen, keysOf(secret), 60_000, Math.ceil(maxPngBytes / 3) * 4 + 4096).render({ conversation: { agentId: "a", roomId: "r", threadId: "svg" }, kind: "svg", page: svg });
        expect(viewportPng(Buffer.from(shot.png, "base64"))).toBe(true);
      }
      expect(await client.exec({ conversation: { agentId: "a", roomId: "r", threadId: "rpc" }, command: "cat /workspace/_room/doc.md", files: { room: ["agent-1", "room-1"], thread: "thread-1" } })).toMatchObject({ exitCode: 0, stdout: "synthetic room file\n" });
      await expect(rpcClient(listen, keysOf("wrong-synthetic-secret-0123456789abcdef"), 5000).exec({ conversation: { agentId: "a", roomId: "r", threadId: "rpc" }, command: "true", files: false })).rejects.toMatchObject({ reason: "auth" });
      const leaving = new AbortController();
      const call = client.exec({ conversation: { agentId: "a", roomId: "r", threadId: "gone" }, command: "sleep 60", files: false, timeoutSeconds: 120 }, leaving.signal);
      await vi.waitFor(async () => { expect((await owned()).length).toBeGreaterThan(0); }, { timeout: 10_000 });
      leaving.abort();
      await expect(call).rejects.toMatchObject({ reason: "timeout" });
      await vi.waitFor(async () => { expect(await owned()).toEqual([]); }, { timeout: 15_000 });
      await vi.waitFor(() => { expect(driver.leases).toBe(0); });
    } finally {
      driver.close();
      await new Promise((resolve) => { server.close(resolve); });
    }
  });

  it("runs as its own process: the doctor's exit code, then a SIGTERM drain that removes its socket", async () => {
    const { env } = await setup();
    const run = (args: string[], extra: Record<string, string> = {}) => {
      const child = spawn(process.execPath, ["service/sandbox-runner/main.ts", ...args], { env: { PATH: process.env["PATH"] ?? "", ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      const exited = new Promise<number | null>((resolve) => { child.on("exit", (code) => { resolve(code); }); });
      return { child, exited, output: () => out };
    };
    const ready = run(["--doctor"]);
    expect(await ready.exited).toBe(0);
    expect(ready.output()).toContain("\"event\":\"sandbox-runner-doctor\"");
    expect(ready.output()).toContain('"internetCeiling":"none"');
    expect(ready.output()).toContain('"egress":false');
    const invalid = run(["--doctor"], { SANDBOX_RUNNER_EGRESS_POOL: "invalid" });
    expect(await invalid.exited).toBe(1);
    expect(invalid.output()).toContain("SANDBOX_RUNNER_EGRESS_POOL");
    const refused = run(["--doctor"], { SANDBOX_RUNNER_ISOLATION: "microvm" });
    expect(await refused.exited).toBe(1);
    expect(refused.output()).toContain("\"reason\":\"isolation-unavailable\"");
    const badSetting = run([], { SANDBOX_RUNNER_LISTEN: "0.0.0.0:8080" });
    expect(await badSetting.exited).toBe(1);
    expect(badSetting.output()).toContain("SANDBOX_RUNNER_LISTEN");

    const serving = run([]);
    const sock = env.SANDBOX_RUNNER_LISTEN.slice("unix:".length);
    await vi.waitFor(() => { expect(serving.output()).toContain("\"event\":\"sandbox-runner-started\""); }, { timeout: 30_000 });
    expect(await rpcClient(env.SANDBOX_RUNNER_LISTEN, keysOf(secret), 5000).health()).toBe(true);
    serving.child.kill("SIGTERM");
    expect(await serving.exited).toBe(0);
    expect(serving.output()).toContain("\"event\":\"sandbox-runner-stopped\"");
    await expect(lstat(sock)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await owned()).toEqual([]);
    console.log(JSON.stringify({ leftover_boxes: (await owned()).length }));
  });
});

describe.skipIf(socket === "" || work === "" || boxImage === "" || runsc === "")("gVisor boxes on a real runsc runtime", () => {
  const raw = new Docker({ socketPath: socket });
  const effective: Record<string, unknown>[] = [];
  const owned = () => raw.listContainers({ all: true, filters: JSON.stringify({ label: [`${ownerLabel}=sandbox-runner`] }) });
  afterAll(async () => { for (const box of await owned().catch(() => [])) await raw.getContainer(box.Id).remove({ force: true, v: true }).catch(() => undefined); });

  class Recording extends DockerodeTransport {
    override async startContainer(id: string) {
      effective.push(await raw.getContainer(id).inspect() as unknown as Record<string, unknown>);
      await super.startContainer(id);
    }
  }

  async function gvisorDriver() {
    const root = await mkdtemp(join(work, "gv-"));
    made.push(root);
    const env = {
      SANDBOX_RUNNER_IMAGE: boxImage, SANDBOX_RUNNER_ISOLATION: "gvisor", SANDBOX_RUNNER_UID: "1000", SANDBOX_RUNNER_GID: "1000",
      SANDBOX_RUNNER_DOCKER_SOCKET: socket, SANDBOX_RUNNER_SECRET_FILE: join(root, "secret"), SANDBOX_RUNNER_LISTEN: `unix:${join(root, "runner.sock")}`,
      SANDBOX_RUNNER_MAX_OUTPUT_BYTES: "8192",
    };
    const docker = new Recording(socket);
    return { env, driver: new BoxDriver({ config: readRunnerConfig(env), image: await admitImage(boxImage, docker), docker }) };
  }

  it.skipIf(runsc !== "real")("runs on gVisor with a noexec /tmp, the file-size limit and a private cgroup namespace", async () => {
    const { driver } = await gvisorDriver();
    await driver.verifyRuntime();
    expect(driver.runtimeFingerprintOk).toBe(true);
    const command = [
      "cat /proc/version", "id -u", "grep ' /tmp ' /proc/mounts",
      "cp /bin/true /tmp/t 2>&1 && /tmp/t 2>&1; echo tmpexec=$?",
      "head -c 10000 /dev/zero > /tmp/big; echo fsize=$?; echo bytes=$(wc -c < /tmp/big)",
      "echo cgroup=$(cat /proc/self/cgroup | tr '\\n' ' ')",
    ].join("; ");
    const result = await driver.exec({ conversation: { agentId: "a", roomId: "r", threadId: "gvisor" }, command, files: false, fileBytes: 4096 });
    console.log(JSON.stringify({ gvisor: result }));
    const lines = result.stdout.split("\n");
    expect(lines[0]).toMatch(gvisorProcVersion);
    expect(lines[1]).toBe("1000");
    expect(lines.find((line) => line.includes(" /tmp "))).toMatch(/noexec/);
    expect(result.stdout).not.toContain("tmpexec=0");
    expect(result.stdout).not.toContain("fsize=0");
    expect(Number(/^bytes=(\d+)$/m.exec(result.stdout)?.[1])).toBeLessThanOrEqual(4096);
    const host = effective.at(-1)?.["HostConfig"] as Record<string, unknown>;
    console.log(JSON.stringify({ effective: { Runtime: host["Runtime"], CgroupnsMode: host["CgroupnsMode"], Tmpfs: host["Tmpfs"], Ulimits: host["Ulimits"] } }));
    expect(host).toMatchObject({ Runtime: "runsc", CgroupnsMode: "private", ReadonlyRootfs: true, CapDrop: ["ALL"], NetworkMode: "none" });

    // The baked probe script, run as the box's user: every fact it reports, and no reach out of the box.
    const probe = await driver.exec({ conversation: { agentId: "a", roomId: "r", threadId: "probe" }, command: "stat -c '%a %u %n' /usr/local/lib/agent-core/probe.sh /usr/local/lib/agent-core/claim.mjs >&2; /bin/sh /usr/local/lib/agent-core/probe.sh 10.255.0.1 10.255.0.2 10.255.0.3:8443", files: false });
    console.log(JSON.stringify({ probeScript: probe }));
    expect(probe.stderr).toBe("555 0 /usr/local/lib/agent-core/probe.sh\n555 0 /usr/local/lib/agent-core/claim.mjs\n");
    const facts = JSON.parse(probe.stdout) as Record<string, unknown>;
    expect(facts["procVersion"]).toMatch(gvisorProcVersion);
    expect(facts).toMatchObject({
      probe: 1, uid: 1000, gid: 1000, hostname: "box", env: ["HOME", "LANG", "LC_ALL", "NO_COLOR", "PATH", "TERM", "TMPDIR"],
      // dash reports the file-size limit in 512-byte blocks: the default 256 MB.
      ulimit: { core: "0", nofile: "256", fsize: String(256 * 1024 * 1024 / 512) },
      egress: { dnsTcp: "closed", dnsUdp: "none", apiTcp: "closed", offCluster: "closed" },
    });
    expect(await owned()).toEqual([]);
  });

  it.skipIf(runsc !== "real")("claims a run once: the claim script exits 0, then 121 for a second start of the same run", async () => {
    const dir = await mkdtemp(join(work, "claim-"));
    made.push(dir);
    await chmod(dir, 0o777);
    const codes: number[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const box = await raw.createContainer({
        Image: boxImage, User: "1000:1000", Entrypoint: ["node", "/usr/local/lib/agent-core/claim.mjs"], Cmd: [],
        HostConfig: { Runtime: "runsc", NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges:true"], Mounts: [{ Type: "bind", Source: dir, Target: "/run/claim", ReadOnly: false }] },
        Labels: { [ownerLabel]: "sandbox-runner" },
      });
      await box.start();
      codes.push(((await box.wait()) as { StatusCode: number }).StatusCode);
      await box.remove({ force: true, v: true });
    }
    expect(codes).toEqual([0, 121]);
    expect(((await stat(join(dir, "started"))).mode & 0o777)).toBe(0o600);
  });

  it.skipIf(runsc !== "spoofed")("refuses every box when the daemon's runsc is really runc, at start, in the doctor and per command", async () => {
    const info = await raw.info() as { Runtimes?: Record<string, { path?: string }> };
    console.log(JSON.stringify({ runscPath: info.Runtimes?.["runsc"]?.path }));
    expect(info.Runtimes?.["runsc"]?.path).toMatch(/runc$/);
    const { env, driver } = await gvisorDriver();
    await expect(driver.verifyRuntime()).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(driver.runtimeFingerprintOk).toBe(false);
    await expect(driver.exec({ conversation: { agentId: "a", roomId: "r", threadId: "spoof" }, command: "echo ran", files: false })).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect((effective.at(-1)?.["HostConfig"] as Record<string, unknown>)["Runtime"]).toBe("runsc");
    await writeFile(env.SANDBOX_RUNNER_SECRET_FILE, secret, { mode: 0o600 });
    await expect(startRunner(env)).rejects.toMatchObject({ reason: "isolation-unavailable" });
    const child = spawn(process.execPath, ["service/sandbox-runner/main.ts", "--doctor"], { env: { PATH: process.env["PATH"] ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    expect(await new Promise((resolve) => { child.on("exit", resolve); })).toBe(1);
    console.log(out.trim());
    expect(out).toContain("\"runtimeFingerprintOk\":false");
    await vi.waitFor(async () => { expect(await owned()).toEqual([]); }, { timeout: 15_000 });
  });
});
