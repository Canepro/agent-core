import Docker from "dockerode";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { egressPolicy } from "../workspace/egress-policy.ts";
import { admitImage, readRunnerConfig } from "./admission.ts";
import { DockerodeTransport } from "./docker-http.ts";
import { egressLabel, egressOwnerLabel } from "./docker-spec.ts";
import { BoxDriver, type ExecRequest } from "./driver.ts";
import { Egress } from "./egress-lease.ts";
import { EgressNetworks, readEgressSettings, upstreamNetwork, dockerEgressPlane } from "./egress-network.ts";
import { deriveRequestKey, deriveResponseKey } from "./protocol.ts";
import { rpcClient } from "./rpc-client.ts";
import { createRpcServer, listenRunner } from "./rpc.ts";

// ADR 0081 proof P1 (the legs C4 owns) on a disposable test machine's real Docker daemon. It needs
// SANDBOX_RUNNER_TEST_DOCKER_SOCKET, SANDBOX_RUNNER_TEST_BOX_IMAGE (deploy/engine/box.Dockerfile, built there),
// SANDBOX_RUNNER_TEST_EGRESS_IMAGE (a stand-in proxy until the gate's image exists: it forwards every CONNECT to port
// 18443 on its upstream network's .1) and SANDBOX_RUNNER_TEST_WORK_DIR; without them it is skipped. The fake upstream
// is this process, on the test machine itself. These legs drive the runner's modules directly. Every name and value is synthetic.

const env = (name: string) => process.env[name] ?? "";
const socket = env("SANDBOX_RUNNER_TEST_DOCKER_SOCKET"), boxImage = env("SANDBOX_RUNNER_TEST_BOX_IMAGE");
const egressImage = env("SANDBOX_RUNNER_TEST_EGRESS_IMAGE"), work = env("SANDBOX_RUNNER_TEST_WORK_DIR");
const owner = "c4-proof";
const keys = { requestKey: deriveRequestKey("synthetic-c4"), responseKey: deriveResponseKey("synthetic-c4") };
// The box marks its folder, then sends one line through its proxy; the fake upstream counts it and answers ok.
// `pad` bytes go up first; `stream` keeps sending 64 KiB every 20 ms instead and never says hit.
const reach = (target = "", pad = 0, stream = false) => `touch /workspace/marker; node -e 'const t="${target}".split(":"),u=new URL(process.env.HTTPS_PROXY),s=require("net").connect(+(t[1]||u.port),t[0]||u.hostname,()=>s.write("CONNECT docs.example.org:443 HTTP/1.1\\r\\n\\r\\n"));let b="";s.on("data",(d)=>{b+=d;if(b.includes("200")&&!s.sent){s.sent=1;if(${String(stream)})setInterval(()=>s.write(Buffer.alloc(65536,120)),20);else s.write(Buffer.alloc(${String(pad)},120).toString()+"hit\\n")}if(b.includes("ok"))process.exit(0)});s.on("error",()=>process.exit(3));setTimeout(()=>process.exit(4),4000)'`;

describe.skipIf(socket === "" || boxImage === "" || egressImage === "" || work === "")("ADR 0081 P1 on a real Docker daemon", () => {
  const raw = new Docker({ socketPath: socket });
  let hits = 0, upstream: Server, root = "";
  const hooks: { started?: (id: string) => Promise<void>; connected?: (network: string) => Promise<void>; cut?: boolean } = {};
  class Hooked extends DockerodeTransport {
    override async startContainer(id: string) { await super.startContainer(id); await hooks.started?.(id); }
    override async connectNetwork(network: string, container: string, ipv4: string) { await super.connectNetwork(network, container, ipv4); await hooks.connected?.(network); }
    // A cut frame: all of it but its last 8 bytes, then the end of input.
    override async attachInput(id: string) {
      const input = await super.attachInput(id);
      return hooks.cut !== true ? input : new Writable({ write: (chunk: Buffer, _encoding, done) => { input.end(chunk.subarray(0, -8), () => { done(); }); } });
    }
  }
  const docker = new Hooked(socket);
  const egressObjects = async () => (await docker.listContainers(`${egressOwnerLabel}=${owner}`)).length + (await docker.listNetworks(`${egressOwnerLabel}=${owner}`)).length;

  beforeAll(async () => {
    root = await mkdtemp(join(work, "c4-"));
    if (await docker.inspectNetwork(upstreamNetwork) === undefined) {
      await raw.createNetwork({ Name: upstreamNetwork, Driver: "bridge", EnableIPv6: false, Options: { "com.docker.network.bridge.enable_icc": "false" } });
    }
    upstream = createServer((socket) => { socket.on("data", (data) => { if (data.toString().includes("hit")) { hits++; socket.end("ok\n"); } }); });
    await new Promise<void>((resolve) => { upstream.listen(18443, "0.0.0.0", resolve); });
  });
  afterAll(async () => {
    upstream.close();
    await rm(root, { recursive: true, force: true });
  });

  async function runner() {
    const config = readRunnerConfig({
      SANDBOX_RUNNER_IMAGE: boxImage, SANDBOX_RUNNER_UID: String(process.getuid?.() ?? 1000), SANDBOX_RUNNER_GID: String(process.getgid?.() ?? 1000), SANDBOX_RUNNER_OWNER: owner, SANDBOX_RUNNER_WORKSPACE_ROOT: root,
      SANDBOX_RUNNER_SECRET_FILE: "/unused", SANDBOX_RUNNER_LISTEN: "unix:/unused/runner.sock", SANDBOX_RUNNER_TIMEOUT_SECONDS: "10",
    });
    const settings = readEgressSettings({
      SANDBOX_RUNNER_EGRESS_IMAGE: egressImage, SANDBOX_RUNNER_EGRESS_RESOLVERS: "9.9.9.9:53", SANDBOX_RUNNER_EGRESS_DENY_CIDRS: "none",
      SANDBOX_RUNNER_EGRESS_POOL: "10.251.0.0/16",
    }, "allow-list");
    const egress = new Egress(settings, dockerEgressPlane(docker, settings.pool, owner), { owner, image: await admitImage(egressImage, docker), limits: config.limits, actionSeconds: 60 });
    await egress.sweep(true);
    expect(await egress.probe()).toBe(true);
    const driver = new BoxDriver({ config, image: await admitImage(boxImage, docker), docker }, egress);
    const policy = egressPolicy({ internet: "allow-list", allowList: ["docs.example.org"], networkedCommandFiles: "conversation", files: true, commandLine: true },
      { runnerRevision: egress.revision, engineRevision: "0".repeat(64) })!;
    const place = async (agentId: string, threadId: string) => {
      const thread = join(root, agentId, "room-1", threadId);
      await mkdir(thread, { recursive: true });
      await rm(join(thread, "marker"), { force: true });
      return { conversation: { agentId, roomId: "room-1", threadId }, files: { room: [agentId, "room-1"] as const, thread: threadId, includeRoom: false }, marker: join(thread, "marker") };
    };
    const online = async (command = reach(), agentId = "agent-1", threadId = "thread-a") => {
      const { marker, ...at } = await place(agentId, threadId);
      const request: ExecRequest = { ...at, command, timeoutSeconds: 8, egress: policy, incarnation: egress.incarnation, egressEpoch: 1 };
      return { request, marker };
    };
    const offline = async (agentId = "agent-1", threadId = "thread-a") => ({ ...await place(agentId, threadId), command: "true", files: false as const, timeoutSeconds: 5 });
    return { egress, driver, online, offline };
  }

  it("records whether the daemon lists a created, unstarted container as a network member", async () => {
    const network = await raw.createNetwork({ Name: "c4-observe", Driver: "bridge", Internal: true, IPAM: { Config: [{ Subnet: "10.252.0.0/29" }] } });
    const box = await raw.createContainer({ Image: boxImage, Cmd: ["true"], HostConfig: { NetworkMode: "c4-observe" }, NetworkingConfig: { EndpointsConfig: { "c4-observe": { IPAMConfig: { IPv4Address: "10.252.0.3" } } } } });
    const members = (await docker.inspectNetwork(network.id))?.members.length ?? -1;
    console.log(`OBSERVE created-member=${String(members > 0)}`);
    await box.remove({ force: true });
    await network.remove();
    expect(members).toBeGreaterThanOrEqual(0);
  });

  it("runs the command only after the exact-pair check, and on a member that joins after start no work ever exists", async () => {
    const { driver, online, egress } = await runner();
    const control = await online();
    await expect(driver.exec(control.request)).resolves.toMatchObject({ exitCode: 0 });
    expect([existsSync(control.marker), hits]).toEqual([true, 1]);
    console.log("PASS hold control");
    const stranger = await raw.createContainer({ Image: boxImage, Entrypoint: ["sleep", "30"] });
    await stranger.start();
    let joins = 0;
    const joinNetwork = async (network: string) => {
      await raw.getNetwork(network).connect({ Container: stranger.id });
      joins++;
    };
    hooks.started = async (id) => {
      const net = Object.keys((await raw.getContainer(id).inspect()).NetworkSettings.Networks).find((name) => name.startsWith("ac-net-"));
      if (net !== undefined) await joinNetwork(net);
    };
    const refused = await online();
    await expect(driver.exec(refused.request)).rejects.toMatchObject({ reason: "isolation-unavailable" });
    hooks.started = undefined;
    // An isolation refusal starts a background runtime probe. Join it before the next fault
    // so that a still-pending probe cannot stand in for the refusal under test.
    await driver.verifyRuntime();
    expect([joins, existsSync(refused.marker), hits]).toEqual([1, false, 1]);
    console.log("PASS hold refusal: no marker, no upstream hit");
    hooks.connected = joinNetwork;
    const early = await online();
    await expect(driver.exec(early.request)).rejects.toMatchObject({ reason: "isolation-unavailable" });
    hooks.connected = undefined;
    expect([joins, existsSync(early.marker), hits]).toEqual([2, false, 1]);
    console.log("PASS foreign member between attaches refused");
    hooks.cut = true;
    const cut = await online();
    await expect(driver.exec(cut.request)).resolves.toMatchObject({ exitCode: 125 });
    hooks.cut = false;
    expect([existsSync(cut.marker), hits]).toEqual([false, 1]);
    console.log("PASS cut frame ran nothing: no marker, no upstream hit");
    await raw.getContainer(stranger.id).remove({ force: true });
    await egress.drain();
    expect(await egressObjects()).toBe(0);
  });

  it("keeps a box from another conversation's proxy, tears down on revoke and on an offline request, and keeps a second agent's proxy", async () => {
    const { driver, online, offline, egress } = await runner();
    await driver.exec((await online(reach(), "agent-1", "thread-b")).request);
    const [proxyB] = await docker.listContainers(`${egressOwnerLabel}=${owner}`);
    const addressB = Object.values((await raw.getContainer(proxyB!.id).inspect()).NetworkSettings.Networks)[0]?.IPAddress ?? "";
    const crossing = await driver.exec((await online(reach(`${addressB}:3128`))).request);
    expect(crossing.exitCode).not.toBe(0);
    console.log(`PASS box in A cannot reach B's proxy (exit ${String(crossing.exitCode)})`);
    const server = createRpcServer(keys, { concurrency: 2, exec: (request, signal) => driver.exec(request, signal), render: () => Promise.reject(new Error("unused")),
      doctor: () => Promise.reject(new Error("unused")), egress: { incarnation: egress.incarnation, revoke: (agentId, epoch) => egress.revoke(agentId, epoch) } });
    const target = `unix:${join(root, "rpc", "runner.sock")}`;
    await mkdir(join(root, "rpc"), { mode: 0o700 });
    await listenRunner(server, target);
    expect(await rpcClient(target, keys, 30_000).revoke({ agentId: "agent-1", incarnation: egress.incarnation, egressEpoch: 2 })).toBe(2);
    server.close();
    expect(await egressObjects()).toBe(0);
    console.log("PASS revoke route removed every proxy and network");
    const later = await online(reach(), "agent-2", "thread-a");
    await driver.exec(later.request);
    const first = await online(reach(), "agent-3", "thread-a");
    await driver.exec(first.request);
    await driver.exec(await offline("agent-3"));
    const left = await docker.listContainers(`${egressOwnerLabel}=${owner}`);
    expect(left.map((one) => one.state)).toEqual(["running"]);
    console.log("PASS offline request tore down its pair; the second agent's proxy stayed");
    const quiet = await offline("agent-2");
    const racing = driver.exec((await online(reach(), "agent-2", "thread-a")).request);
    // The offline request arrives while the online one is inside its setup, holding the pair.
    while ((await docker.listNetworks(`${egressOwnerLabel}=${owner}`)).length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.allSettled([racing, driver.exec(quiet)]);
    expect(await egressObjects()).toBe(0);
    console.log("PASS offline during online setup leaves no egress");
    await writeFile(join(root, "done"), "");
  });

  it("leaves the member bridge without a host IPv4 address, unlike a plain internal bridge", async () => {
    // Docker 28.0.4 can omit an automatic gateway from IPAM.Config. Check the Linux bridges themselves.
    // An empty bridge has no carrier. Use ip so a missing bridge fails and a down one still lists its addresses.
    const addresses = (id: string) => execFileSync("ip", ["-o", "-4", "addr", "show", "dev", `br-${id.slice(0, 12)}`], { encoding: "utf8" }).trim();
    const subnet = "10.252.0.8/29";
    const plain = await raw.createNetwork({ Name: "c4-plain", Driver: "bridge", Internal: true, IPAM: { Config: [{ Subnet: subnet }] } });
    try {
      expect(addresses(plain.id)).toContain("inet 10.252.0.9/29 ");
    } finally { await plain.remove(); }
    const networks = new EgressNetworks(docker, subnet, owner);
    const member = await networks.open(undefined, { [egressLabel.pair]: "control", [egressLabel.member]: "control" });
    try {
      expect(addresses(member.id)).toBe("");
    } finally { await networks.remove(member); }
    const explicit = await raw.createNetwork({ Name: "c4-explicit", Driver: "bridge", Internal: true, IPAM: { Config: [{ Subnet: subnet, Gateway: "10.252.0.10" }] } });
    try {
      expect((await docker.inspectNetwork(explicit.id))?.gateways).toEqual(["10.252.0.10"]);
    } finally { await explicit.remove(); }
  });

  it("reads the proxy's upstream bytes while it runs, charges all it was given once it is killed mid-transfer, and runs it with no search domain and its own limits", async () => {
    const { driver, online, egress } = await runner();
    await expect(driver.exec((await online(reach("", 2_000_000), "agent-5", "thread-a")).request)).resolves.toMatchObject({ exitCode: 0 });
    const [proxy] = await docker.listContainers(`${egressOwnerLabel}=${owner}`);
    const facts = await raw.getContainer(proxy!.id).inspect();
    const bytes = await docker.upstreamBytes(proxy!.id);
    console.log(`OBSERVE links=${Object.keys((await raw.getContainer(proxy!.id).stats({ stream: false })).networks).sort().join(",")} out-mb=${String(Math.floor((bytes?.out ?? 0) / 1e6))} in-kb=${String(Math.floor((bytes?.in ?? 0) / 1e3))}`);
    // eth0 is the upstream link only if the 2 MB the box sent left on it, and not as much came back.
    expect([bytes!.out > 2_000_000, bytes!.in < 1_000_000]).toEqual([true, true]);
    const host = facts.HostConfig as { DnsSearch?: string[]; Memory?: number; PidsLimit?: number; Ulimits?: { Name: string; Hard: number }[] };
    expect([host.DnsSearch, host.Memory, host.PidsLimit, host.Ulimits?.find((one) => one.Name === "nofile")?.Hard]).toEqual([["."], 256 * 1024 * 1024, 128, 160]);
    console.log("PASS upstream bytes read on eth0, egress container has DnsSearch dot and its limits");
    // While the box streams through it, the proxy has a member network too: eth0 must still be the link the bytes leave on.
    let attached: { links: string[]; out: number; in: number } | undefined;
    const gate = raw.getContainer(proxy!.id);
    const read = gate.stats.bind(gate) as unknown as (options: { stream: false; "one-shot": true }) => Promise<Docker.ContainerStats>;
    hooks.started = async () => {
      setTimeout(() => {
        void read({ stream: false, "one-shot": true }).then((stats) => { attached = { links: Object.keys(stats.networks).sort(), out: stats.networks["eth0"]?.tx_bytes ?? 0, in: stats.networks["eth0"]?.rx_bytes ?? 0 }; }, () => undefined)
          .finally(() => { void gate.kill().catch(() => undefined); });
      }, 1_500);
    };
    await driver.exec((await online(reach("", 0, true), "agent-5", "thread-a")).request).catch(() => undefined);
    hooks.started = undefined;
    // Growth since the first transfer's read: the streamed bytes, not that transfer's.
    const grew = { out: (attached?.out ?? 0) - bytes!.out, in: (attached?.in ?? 0) - bytes!.in };
    console.log(`OBSERVE links=${attached?.links.join(",") ?? ""} out-mb=${String(Math.floor(grew.out / 1e6))} in-kb=${String(Math.floor(grew.in / 1e3))}`);
    expect([(attached?.links.length ?? 0) > 1, grew.out > 500_000, grew.in * 2 < grew.out]).toEqual([true, true, true]);
    const exited = await docker.upstreamBytes(proxy!.id).catch(() => "failed");
    console.log(`OBSERVE exited-read=${exited === undefined ? "none" : typeof exited}`);
    await egress.tick();
    await expect(driver.exec((await online(reach(), "agent-5", "thread-a")).request)).rejects.toMatchObject({ reason: "allowance-used" });
    console.log("PASS gate killed mid-transfer: whole allowance charged, next online refused");
    await egress.drain();
    expect(await egressObjects()).toBe(0);
  });

  it("refuses online egress once a second runner under the same owner has made egress", async () => {
    const one = await runner();
    const two = await runner();
    await two.driver.exec((await two.online(reach(), "agent-9", "thread-z")).request);
    await expect(one.driver.exec((await one.online()).request)).rejects.toMatchObject({ reason: "isolation-unavailable" });
    console.log("PASS second runner fenced");
    expect((await one.egress.sweep()) && await egressObjects()).toBe(0);
    expect((await docker.listContainers(`${egressLabel.incarnation}=${two.egress.incarnation}`)).length).toBe(0);
  });
});
