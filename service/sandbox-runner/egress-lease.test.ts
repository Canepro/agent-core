import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { observeLog } from "../log-line.ts";
import type { GateArgument } from "../sandbox-egress/argument.ts";
import { egressPolicy, type PolicyObject, policyDigest } from "../workspace/egress-policy.ts";
import { egressLabel, egressOwnerLabel } from "./docker-spec.ts";
import { BoxDriver, type ExecRequest } from "./driver.ts";
import { Egress } from "./egress-lease.ts";
import { EgressNetworks, readEgressSettings, upstreamNetwork, dockerEgressPlane } from "./egress-network.ts";
import { FakeDocker, testConfig, testImage } from "./test/fake-docker.ts";

// ADR 0081 sections 5 and 9 against the fake daemon: an online box's command goes in only once its network holds
// exactly the proxy and the box; any request tears a pair's egress down before it runs offline or under a new digest;
// revoke raises the agent's epoch floor before it waits for the pair; leftovers and another runner's egress refuse
// online until a sweep confirms them gone. A real daemon runs the same legs in real-docker-egress.test.ts.

const config = testConfig();
const image = { ref: `box@${testImage}`, id: testImage, inheritedEnvKeys: [] };
const egressImage = { ref: `egress@sha256:${"b".repeat(64)}`, id: `sha256:${"b".repeat(64)}`, inheritedEnvKeys: [] };
const egressEnv = { SANDBOX_RUNNER_EGRESS_IMAGE: egressImage.ref, SANDBOX_RUNNER_EGRESS_RESOLVERS: "9.9.9.9:53", SANDBOX_RUNNER_EGRESS_DENY_CIDRS: "none" };
const settings = readEgressSettings(egressEnv, "allow-list");
const conversation = { agentId: "agent-1", roomId: "room-1", threadId: "thread-1" };

async function setup(env: Record<string, string> = {}, actionSeconds = 60) {
  const docker = new FakeDocker();
  await docker.createNetwork({ Name: upstreamNetwork, Driver: "bridge", Internal: false, Attachable: false, EnableIPv6: false, IPAM: { Driver: "default", Config: [{ Subnet: "172.30.0.0/24" }] }, Options: { "com.docker.network.bridge.enable_icc": "false" }, Labels: {} });
  const own = readEgressSettings({ ...egressEnv, ...env }, "allow-list");
  const egress = new Egress(own, dockerEgressPlane(docker, own.pool, config.owner), { owner: config.owner, image: egressImage, limits: config.limits, actionSeconds });
  await egress.sweep(true);
  await egress.probe();
  docker.behaviour = { ...docker.behaviour, hang: true };
  const driver = new BoxDriver({ config, image, docker }, egress);
  const policy = egressPolicy({ internet: "allow-list", allowList: ["docs.example.org"], files: false, commandLine: true }, { runnerRevision: egress.revision, engineRevision: "0".repeat(64) })!;
  const online = (egressEpoch = 1, egressPolicyOverride = policy): ExecRequest => ({ conversation, command: "touch /tmp/marker", files: false, timeoutSeconds: 5, egress: egressPolicyOverride, incarnation: egress.incarnation, egressEpoch });
  const offline = (): ExecRequest => ({ conversation, command: "true", files: false, timeoutSeconds: 1 });
  const egressObjects = () => [...[...docker.boxes.values()].filter((box) => box.labels[egressOwnerLabel] === config.owner), ...[...docker.networks.values()].filter((one) => one.spec.Name !== upstreamNetwork)];
  return { docker, egress, driver, policy, online, offline, egressObjects };
}
const changed = (policy: PolicyObject) => ({ policy, policyDigest: policyDigest(policy) });
const proxySpecs = (docker: FakeDocker) => docker.created.filter((spec) => spec.Labels[egressLabel.member] === "proxy");
const gate = (docker: FakeDocker) => JSON.parse(proxySpecs(docker).at(-1)?.Cmd[0] ?? "{}") as GateArgument;

afterEach(() => { vi.useRealTimers(); });

describe("the online box's hold", () => {
  for (const membersAtCreate of [false, true]) {
    it(`sends the command only after the network holds exactly the proxy and the box (created boxes listed: ${String(membersAtCreate)})`, async () => {
      const { docker, driver, online } = await setup();
      docker.membersAtCreate = membersAtCreate;
      await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
      expect(docker.received).toEqual(["touch /tmp/marker"]);
      expect(docker.calls.lastIndexOf("startContainer")).toBeLessThan(docker.calls.lastIndexOf("inspectNetwork"));
    });
  }

  it("refuses with no command ever sent when a foreign member joins after the box starts, and tears the pair down", async () => {
    const { docker, driver, online, egressObjects } = await setup();
    const charged: unknown[] = [];
    onTestFinished(observeLog((fields) => { if ("bytesOut" in fields) charged.push(fields["bytesOut"]); }));
    const start = docker.startContainer.bind(docker);
    docker.startContainer = async (id) => {
      await start(id);
      const network = [...docker.networks.values()].find((one) => one.connected.size > 0 && one.spec.Name !== upstreamNetwork);
      if (network !== undefined && docker.boxes.get(id)?.spec.OpenStdin === true) network.connected.set(docker.addBox({}), "10.250.0.4");
    };
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(docker.received).toEqual([]);
    expect(egressObjects()).toEqual([]);
    // A refusal is a certain answer: the proxy is charged its read (zero here), not everything it was given.
    expect(charged).toEqual([0]);
  });

  it("ends a stdin handoff whose deadline passes before or during the write, or whose write fails, sends nothing and removes the box", async () => {
    const { docker, driver, online } = await setup();
    const inspect = docker.inspectNetwork.bind(docker);
    let writes = 0;
    docker.inspectNetwork = async (id) => { if ([...docker.boxes.values()].some((box) => box.running && box.spec.OpenStdin)) await new Promise((resolve) => setTimeout(resolve, 1_200)); return inspect(id); };
    docker.onWrite = () => { writes++; return Promise.resolve(); };
    await expect(driver.exec({ ...online(), timeoutSeconds: 1 })).rejects.toMatchObject({ reason: "timeout" });
    docker.inspectNetwork = inspect;
    expect(writes).toBe(0);
    docker.onWrite = () => new Promise(() => undefined);
    await expect(driver.exec({ ...online(), timeoutSeconds: 1 })).rejects.toMatchObject({ reason: "timeout" });
    docker.onWrite = () => Promise.reject(new Error("synthetic-write-failure"));
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "runner-failed" });
    docker.onWrite = undefined;
    expect([docker.received, [...docker.boxes.values()].filter((box) => box.spec.OpenStdin)]).toEqual([[], []]);
    await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
  });

  it("requires an upstream bridge suitable for outbound internet both at the probe and at use", async () => {
    const { docker, driver, online, egress, egressObjects } = await setup();
    const upstream = [...docker.networks.values()].find((one) => one.spec.Name === upstreamNetwork)!;
    const options = upstream.spec.Options;
    for (const change of [
      { Options: {} }, { EnableIPv6: true }, { Driver: "overlay" }, { Internal: true },
      { Options: { ...options, "com.docker.network.bridge.enable_ip_masquerade": "false" } },
      { Options: { ...options, "com.docker.network.bridge.gateway_mode_ipv4": "routed" } },
      { IPAM: { ...upstream.spec.IPAM, Config: [...upstream.spec.IPAM.Config, { Subnet: "fd00::/64" }] } },
    ]) {
      const kept = { ...upstream.spec };
      Object.assign(upstream.spec, change);
      await expect(driver.exec(online())).rejects.toMatchObject({ reason: "isolation-unavailable" });
      expect(await egress.available()).toBe(false);
      upstream.spec = kept;
      expect(await egress.available()).toBe(true);
      expect(egressObjects()).toEqual([]);
    }
    await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
  });

  it("runs the standalone doctor beside a live proxy and reports a broken bridge without closing that proxy", async () => {
    const { docker, driver, online } = await setup();
    await driver.exec(online());
    const proxy = [...docker.boxes].find(([, box]) => box.labels[egressLabel.member] === "proxy")![0];
    const upstream = [...docker.networks.values()].find((one) => one.spec.Name === upstreamNetwork)!;
    const env = {
      ...egressEnv, SANDBOX_RUNNER_INTERNET_CEILING: "allow-list", SANDBOX_RUNNER_EGRESS_IMAGE: testImage,
      SANDBOX_RUNNER_IMAGE: testImage, SANDBOX_RUNNER_UID: "1000", SANDBOX_RUNNER_GID: "1000",
      SANDBOX_RUNNER_SECRET_FILE: "/run/secrets/sandbox", SANDBOX_RUNNER_LISTEN: "unix:/run/sandbox/doctor.sock",
      SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE: "true",
    };
    // The doctor and the serving driver use the same synthetic daemon.
    vi.resetModules();
    vi.doMock("./docker-http.ts", () => ({ DockerodeTransport: function transport() { return docker; } }));
    try {
      const { doctor } = await import("./start.ts");
      docker.behaviour.hang = false;
      expect(await doctor(env)).toMatchObject({ internetCeiling: "allow-list", ready: true, egress: true });
      upstream.spec.Internal = true;
      expect(await doctor(env)).toMatchObject({ ready: false, reason: "isolation-unavailable", egress: false });
      upstream.spec.Internal = false;
      expect(docker.boxes.has(proxy)).toBe(true);
      docker.behaviour.hang = true;
      await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
      expect(proxySpecs(docker)).toHaveLength(1);
    } finally {
      vi.doUnmock("./docker-http.ts");
      vi.resetModules();
    }
  });

  it("refuses a member network that reports a gateway before the box exists", async () => {
    const { docker, driver, online, egressObjects } = await setup();
    docker.onConnect = (id) => { const network = docker.networks.get(id); if (network !== undefined) network.gateways = ["10.250.0.1"]; };
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(docker.created.filter((spec) => spec.OpenStdin)).toEqual([]);
    expect(egressObjects()).toEqual([]);
  });
});

describe("the runner fence", () => {
  it("tears a pair's live egress down, confirmed, before an offline command for it runs, and leaves the pair free", async () => {
    const { docker, egress, driver, online, offline, egressObjects } = await setup();
    await driver.exec(online());
    expect(egressObjects()).toHaveLength(1);
    // Another runner's object that happens to carry this pair's label is not this runner's to remove.
    const foreign = docker.addBox({ [egressOwnerLabel]: "another-runner", [egressLabel.pair]: [...docker.boxes.values()].find((box) => box.labels[egressLabel.member] === "proxy")!.labels[egressLabel.pair]! });
    docker.behaviour = { ...docker.behaviour, hang: false };
    await driver.exec(offline());
    expect(egressObjects()).toEqual([]);
    expect(docker.calls.lastIndexOf("removeNetwork")).toBeLessThan(docker.calls.lastIndexOf("createContainer"));
    // None of these may wait out the pair's lock (10 s, beyond the test's limit) or answer egress-busy.
    await driver.exec(offline());
    docker.behaviour = { ...docker.behaviour, hang: true };
    await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
    expect(await egress.revoke("agent-1", 2)).toBe(1);
    expect(docker.boxes.has(foreign)).toBe(true);
  });

  it("refuses the pair as egress-teardown-failed until a retried teardown is confirmed", async () => {
    const { docker, driver, online, offline } = await setup();
    await driver.exec(online());
    docker.behaviour = { ...docker.behaviour, hang: false };
    docker.keepRemoved = true;
    await expect(driver.exec(offline())).rejects.toMatchObject({ reason: "egress-teardown-failed" });
    await expect(driver.exec(offline())).rejects.toMatchObject({ reason: "egress-teardown-failed" });
    docker.keepRemoved = false;
    await expect(driver.exec(offline())).resolves.toMatchObject({ exitCode: 0 });
  });

  it("refuses a port outside the runner's setting, an old runnerRevision or a mode above its ceiling as policy-stale", async () => {
    const { driver, policy, online, egressObjects } = await setup();
    for (const stale of [{ ports: [443, 8443] }, { runnerRevision: "1".repeat(64) }, { mode: "full" as const, hosts: [] }]) {
      await expect(driver.exec(online(1, changed({ ...policy.policy, ...stale })))).rejects.toMatchObject({ reason: "policy-stale" });
    }
    expect(egressObjects()).toEqual([]);
  });
});

describe("revoke and the policy epoch (T5, runner legs)", () => {
  it("refuses a request stamped with an epoch below the agent's floor and leaves no egress", async () => {
    const { egress, driver, online, egressObjects } = await setup();
    await driver.exec(online(4));
    expect(await egress.revoke("agent-1", 5)).toBe(1);
    await expect(driver.exec(online(4))).rejects.toMatchObject({ reason: "policy-stale" });
    expect(egressObjects()).toEqual([]);
  });

  for (const boundary of ["proxy create", "stdin check"]) {
    it(`refuses a request held at its ${boundary} while a revoke runs, sends nothing, and answers the revoke only after it`, async () => {
      const { docker, egress, driver, online, egressObjects } = await setup();
      let letGo!: () => void;
      const held = new Promise<void>((resolve) => { letGo = resolve; });
      const create = docker.createContainer.bind(docker), inspect = docker.inspectNetwork.bind(docker);
      let reached = false;
      const hold = async () => { reached = true; await held; };
      if (boundary === "proxy create") docker.createContainer = async (name, spec) => { if (spec.Labels[egressLabel.member] === "proxy") await hold(); return create(name, spec); };
      else docker.inspectNetwork = async (id) => { if ([...docker.boxes.values()].some((box) => box.running && box.spec.OpenStdin)) await hold(); return inspect(id); };
      const order: string[] = [];
      const request = driver.exec(online()).catch((error: unknown) => { order.push("request"); throw error; });
      await vi.waitFor(() => { expect(reached).toBe(true); });
      const revoke = egress.revoke("agent-1", 2).then((count) => { order.push("revoke"); return count; });
      letGo();
      await expect(request).rejects.toMatchObject({ reason: "policy-stale" });
      await revoke;
      expect([order, docker.received]).toEqual([["request", "revoke"], []]);
      expect(egressObjects()).toEqual([]);
    });
  }

  it("keeps the pair's lock through the stdin handoff, so a revoke during the write answers only after it", async () => {
    const { docker, egress, driver, online, egressObjects } = await setup();
    let letGo!: () => void, reached = false, answered = false;
    const held = new Promise<void>((resolve) => { letGo = resolve; });
    docker.onWrite = async () => { reached = true; await held; };
    const request = driver.exec(online());
    await vi.waitFor(() => { expect(reached).toBe(true); });
    const revoke = egress.revoke("agent-1", 2).then(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(answered).toBe(false);
    letGo();
    await revoke;
    expect(docker.received).toEqual(["touch /tmp/marker"]);
    await Promise.allSettled([request]);
    expect(egressObjects()).toEqual([]);
  });

  it("writes nothing once a revoke has raised the floor, whichever promise turn after the last admission it lands on", async () => {
    for (let turns = 0; turns < 16; turns++) {
      const { docker, egress, driver, online } = await setup();
      const inspect = docker.inspectNetwork.bind(docker), events: string[] = [];
      let revoked: Promise<unknown> = Promise.resolve();
      docker.inspectNetwork = async (id) => {
        const facts = await inspect(id);
        if (events.length > 0 || ![...docker.boxes.values()].some((box) => box.running && box.spec.OpenStdin)) return facts;
        events.push("admitted");
        let hop = Promise.resolve();
        for (let turn = 0; turn < turns; turn++) hop = hop.then(() => undefined);
        void hop.then(() => { events.push("revoke"); revoked = egress.revoke("agent-1", 2).catch(() => 0); });
        return facts;
      };
      docker.onWrite = () => { events.push("write"); return Promise.resolve(); };
      await driver.exec(online()).catch(() => undefined);
      await revoked;
      expect(events.includes("write") ? events.indexOf("write") < events.indexOf("revoke") : docker.received.length === 0, `after ${String(turns)} turns`).toBe(true);
    }
  });

  it("answers egress-busy when its wait for the pair's lock times out", async () => {
    const { docker, egress, driver, online } = await setup();
    let reached = false;
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (name, spec) => { if (spec.Labels[egressLabel.member] === "proxy") { reached = true; await new Promise(() => undefined); } return create(name, spec); };
    void driver.exec(online()).catch(() => undefined);
    await vi.waitFor(() => { expect(reached).toBe(true); });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const revoke = egress.revoke("agent-1", 2);
    const settled = expect(revoke).rejects.toMatchObject({ reason: "egress-busy" });
    await vi.advanceTimersByTimeAsync(10_000);
    await settled;
  });
});

describe("the egress sweep", () => {
  it("removes an earlier runner's leftovers at start, and refuses online while another incarnation's egress exists", async () => {
    const docker = new FakeDocker();
    docker.addBox({ [egressOwnerLabel]: config.owner, [egressLabel.incarnation]: "earlier" });
    const egress = new Egress(settings, dockerEgressPlane(docker, settings.pool, config.owner), { owner: config.owner, image: egressImage, limits: config.limits, actionSeconds: 60 });
    expect(await egress.available()).toBe(false);
    expect(await egress.sweep(true)).toBe(true);
    expect(docker.boxes.size).toBe(0);
    const { docker: live, driver, online, egressObjects } = await setup();
    live.addBox({ [egressOwnerLabel]: config.owner, [egressLabel.incarnation]: "second-runner" });
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(egressObjects()).toEqual([]);
    await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
  });
});

describe("leases, idle time and the allowance (T6)", () => {
  it("keeps a proxy for its lease whatever the actions, renews it for an action that could outrun it, and ends it at the lease or after 15 idle minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { docker, egress, driver, online, egressObjects } = await setup({ SANDBOX_RUNNER_EGRESS_LEASE_MINUTES: "20" });
    const closed: unknown[] = [];
    const stop = observeLog((fields) => { if (fields["event"] === "sandbox-egress-closed") closed.push(fields["reason"]); });
    const at = (minutes: number) => { vi.setSystemTime(start + minutes * 60_000); };
    const start = Date.now();
    try {
      for (const [minutes, proxies] of [[0, 1], [10, 1], [19.5, 2], [30, 2]] as const) {
        at(minutes);
        await driver.exec(online());
        await egress.tick();
        expect(proxySpecs(docker), `at ${String(minutes)} minutes`).toHaveLength(proxies);
      }
      at(39.6);
      await egress.tick();
      expect(egressObjects(), "the lease's end, on the timer").toEqual([]);
      await driver.exec(online());
      at(54.7);
      await egress.tick();
      expect([closed, proxySpecs(docker).length, egressObjects()]).toEqual([["expired", "expired", "idle"], 3, []]);
    } finally {
      stop();
    }
  });

  it("carries each proxy's final read to the next, and charges all a proxy was given, once, when its read fails, is empty, it exited, its start or a member step gave up or its removal is unconfirmed, refusing until the window frees", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { docker, egress, driver, online } = await setup({ SANDBOX_RUNNER_EGRESS_MAX_OUT_MB: "1", SANDBOX_RUNNER_EGRESS_MAX_IN_MB: "10" });
    const mb = 1024 * 1024, whole = { outBytes: mb, inBytes: 10 * mb };
    const charges: unknown[] = [];
    onTestFinished(observeLog((fields) => { if ("bytesOut" in fields) charges.push(fields["reason"]); }));
    const memberGaveUp = async (call: "createNetwork" | "connectNetwork") => {
      docker.egressFailures.set(call, new Error("synthetic-client-timeout"));
      await driver.exec(online(epoch)).catch(() => undefined);
      docker.egressFailures.delete(call);
    };
    let epoch = 1;
    docker.upstream = { out: 1000, in: 5000 };
    await driver.exec(online(epoch));
    await egress.revoke("agent-1", ++epoch);
    await driver.exec(online(epoch));
    expect(gate(docker).allowance).toEqual({ outBytes: mb - 1000, inBytes: 10 * mb - 5000 });
    const failures: Record<string, () => Promise<unknown>> = {
      unreadable: () => { docker.egressFailures.set("upstreamBytes", new Error("synthetic-stats-failure")); return egress.revoke("agent-1", ++epoch); },
      empty: () => { docker.upstream = undefined; return egress.revoke("agent-1", ++epoch); },
      exited: async () => { await docker.killContainer([...docker.boxes.values()].find((box) => box.running && box.labels[egressLabel.member] === "proxy")!.id); await egress.tick(); },
      "start gave up": async () => {
        await egress.revoke("agent-1", ++epoch);
        const start = docker.startContainer.bind(docker);
        docker.startContainer = async (id) => { docker.startContainer = start; await start(id); throw new Error("synthetic-client-timeout"); };
        await driver.exec(online(epoch)).catch(() => undefined);
      },
      // The proxy reads zero throughout these three: only the whole allowance makes the next request run out.
      "member create gave up": () => memberGaveUp("createNetwork"),
      "member connect gave up": () => memberGaveUp("connectNetwork"),
      "removal unconfirmed": async () => {
        const before = charges.length;
        docker.keepRemoved = true;
        await egress.revoke("agent-1", ++epoch).catch(() => undefined);
        docker.keepRemoved = false;
        expect([await egress.sweep(), charges.length - before]).toEqual([true, 1]);
      },
    };
    for (const [name, fail] of Object.entries(failures)) {
      await fail();
      docker.egressFailures.delete("upstreamBytes");
      docker.upstream = { out: 0, in: 0 };
      await expect(driver.exec(online(epoch)), name).rejects.toMatchObject({ reason: "allowance-used" });
      vi.setSystemTime(Date.now() + 24 * 3_600_000 + 1);
      await expect(driver.exec(online(epoch)), name).resolves.toMatchObject({ exitCode: 0 });
      expect(gate(docker).allowance, name).toEqual(whole);
    }
  });
});

describe("what refuses online before any egress", () => {
  it("refuses online as lease-too-short unless the lease outlasts the longest action by a minute, offline still running", async () => {
    expect(await (await setup({ SANDBOX_RUNNER_EGRESS_LEASE_MINUTES: "2" }, 60)).egress.probe()).toBe(true);
    const { docker, egress, driver, online, offline, egressObjects } = await setup({ SANDBOX_RUNNER_EGRESS_LEASE_MINUTES: "2" }, 61);
    expect(await egress.probe()).toBe(false);
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "lease-too-short" });
    docker.behaviour = { ...docker.behaviour, hang: false };
    await expect(driver.exec(offline())).resolves.toMatchObject({ exitCode: 0 });
    expect(egressObjects()).toEqual([]);
  });

  it("refuses online on a daemon before 28.0 or whose scratch network shows a gateway, and denies the daemon's default pools", async () => {
    const { docker, egress, driver, online, offline, egressObjects } = await setup();
    for (const change of [() => { docker.version = "27.5.1"; }, () => { docker.newGateways = ["10.250.0.1"]; }]) {
      change();
      expect(await egress.probe()).toBe(false);
      await expect(driver.exec(online())).rejects.toMatchObject({ reason: "isolation-unavailable" });
      expect(egressObjects()).toEqual([]);
      docker.version = "29.1.0";
      docker.newGateways = [];
    }
    docker.behaviour = { ...docker.behaviour, hang: false };
    await expect(driver.exec(offline())).resolves.toMatchObject({ exitCode: 0 });
    docker.behaviour = { ...docker.behaviour, hang: true };
    expect(await egress.probe()).toBe(true);
    await egress.tick();
    await driver.exec(online());
    const before = egress.revision;
    docker.pools = ["172.17.0.0/16"];
    expect(await egress.probe()).toBe(true);
    // Another effective deny list is another runnerRevision: the live proxy goes and the old policy is stale.
    await egress.tick();
    expect([egress.revision === before, egressObjects()]).toEqual([false, []]);
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "policy-stale" });
    const current = egressPolicy({ internet: "allow-list", allowList: ["docs.example.org"], files: false, commandLine: true }, { runnerRevision: egress.revision, engineRevision: "0".repeat(64) })!;
    await driver.exec(online(1, current));
    expect([gate(docker).denyCidrs.includes("172.17.0.0/16"), egressObjects().length]).toEqual([true, 1]);
  });

  for (const boundary of ["listing", "member admission"]) {
    it(`refuses a request whose runnerRevision a probe changed while it was held at its ${boundary}, and sends nothing`, async () => {
      const { docker, egress, driver, online, egressObjects } = await setup();
      let letGo!: () => void, reached = false;
      const held = new Promise<void>((resolve) => { letGo = resolve; });
      const list = docker.listContainers.bind(docker), inspect = docker.inspectNetwork.bind(docker);
      if (boundary === "listing") docker.listContainers = async (label) => {
        if (!label.startsWith(egressOwnerLabel)) return list(label);
        docker.listContainers = list;
        reached = true;
        await held;
        return list(label);
      };
      else docker.inspectNetwork = async (id) => {
        if (![...docker.boxes.values()].some((box) => box.running && box.spec.OpenStdin)) return inspect(id);
        docker.inspectNetwork = inspect;
        reached = true;
        await held;
        return inspect(id);
      };
      const request = driver.exec(online());
      await vi.waitFor(() => { expect(reached).toBe(true); });
      docker.pools = ["172.17.0.0/16"];
      expect(await egress.probe()).toBe(true);
      letGo();
      await expect(request).rejects.toMatchObject({ reason: "policy-stale" });
      expect([docker.received, egressObjects()]).toEqual([[], []]);
      const fresh = egressPolicy({ internet: "allow-list", allowList: ["docs.example.org"], files: false, commandLine: true }, { runnerRevision: egress.revision, engineRevision: "0".repeat(64) })!;
      await expect(driver.exec(online(1, fresh))).resolves.toMatchObject({ exitCode: 0 });
      expect(docker.received).toEqual(["touch /tmp/marker"]);
    });
  }

  it("frees a probe's subnet when the daemon refuses its scratch network, so repeated refusals never drain the pool", async () => {
    const { docker, egress } = await setup({ SANDBOX_RUNNER_EGRESS_POOL: "10.250.0.0/29" });
    docker.egressFailures.set("createNetwork", Object.assign(new Error("synthetic-conflict"), { statusCode: 409 }));
    expect([await egress.probe(), await egress.probe()]).toEqual([false, false]);
    docker.egressFailures.delete("createNetwork");
    expect(await egress.probe()).toBe(true);
  });

  it("ends a proxy on the timer once its upstream read reaches what its gate was given, and refuses the pair after", async () => {
    const { docker, egress, driver, online, egressObjects } = await setup();
    const closed: unknown[] = [];
    onTestFinished(observeLog((fields) => { if (fields["event"] === "sandbox-egress-closed") closed.push(fields["reason"]); }));
    await driver.exec(online());
    docker.upstream = { out: gate(docker).allowance.outBytes, in: 0 };
    await egress.tick();
    expect([closed, egressObjects()]).toEqual([["allowance-used"], []]);
    await expect(driver.exec(online())).rejects.toMatchObject({ reason: "allowance-used" });
  });

  it("keeps a pair whose longest action outlasts the idle limit until that action could have ended", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { egress, driver, online, egressObjects } = await setup({ SANDBOX_RUNNER_EGRESS_LEASE_MINUTES: "120" }, 30 * 60);
    const start = Date.now();
    await driver.exec(online());
    vi.setSystemTime(start + 16 * 60_000);
    await egress.tick();
    expect(egressObjects()).toHaveLength(1);
    vi.setSystemTime(start + 30 * 60_000);
    await egress.tick();
    expect(egressObjects()).toEqual([]);
  });

  it("lets shutdown wait for a tick that holds a pair, so its proxy is charged once and removed, confirmed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { docker, egress, driver, online, egressObjects } = await setup();
    const charges: unknown[] = [];
    onTestFinished(observeLog((fields) => { if ("bytesOut" in fields) charges.push(fields["reason"]); }));
    await driver.exec(online());
    vi.setSystemTime(Date.now() + 61 * 60_000);
    const read = docker.upstreamBytes.bind(docker);
    let held: (() => void) | undefined;
    docker.upstreamBytes = (id) => { docker.upstreamBytes = read; return new Promise((resolve) => { held = () => { resolve(read(id)); }; }); };
    const ticking = egress.tick();
    await vi.waitFor(() => { expect(held).toBeDefined(); });
    const draining = egress.drain();
    await new Promise((resolve) => setImmediate(resolve));
    held?.();
    await ticking;
    expect([await draining, charges, egressObjects()]).toEqual([true, ["expired"], []]);
  });

  it("ends an expired pair while other pairs' reads hang, and starts no tick while one runs", async () => {
    const { docker, egress, driver, online } = await setup();
    for (const threadId of ["thread-1", "thread-2", "thread-3"]) await driver.exec({ ...online(), conversation: { ...conversation, threadId } });
    const proxies = [...docker.boxes.values()].filter((box) => box.labels[egressLabel.member] === "proxy").map((box) => box.id), free = proxies.at(-1)!;
    const read = docker.upstreamBytes.bind(docker);
    docker.upstreamBytes = (id) => id === free ? read(id) : new Promise(() => undefined);
    const ticks = vi.spyOn(egress, "tick");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(Date.now() + 61 * 60_000);
    egress.start(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => { expect(docker.boxes.has(free)).toBe(false); });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ticks).toHaveBeenCalledTimes(1);
  });

  it("counts a proxy still starting toward the cap", async () => {
    const { docker, driver, online } = await setup({ SANDBOX_RUNNER_EGRESS_MAX: "1" });
    let reached = false;
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (name, spec) => { if (spec.Labels[egressLabel.member] === "proxy" && !reached) { reached = true; await new Promise(() => undefined); } return create(name, spec); };
    void driver.exec(online()).catch(() => undefined);
    await vi.waitFor(() => { expect(reached).toBe(true); });
    await expect(driver.exec({ ...online(), conversation: { ...conversation, threadId: "thread-2" } })).rejects.toMatchObject({ reason: "capacity" });
  });
});

describe("leftovers (D1653 findings 1 and 4)", () => {
  it("keeps a subnet taken after a create the client gave up on, and after a removal that never saw its network, until a teardown sees it", async () => {
    const docker = new FakeDocker();
    const networks = new EgressNetworks(docker, "10.250.0.0/29", config.owner);
    const labels = { [egressOwnerLabel]: config.owner, [egressLabel.pair]: "synthetic-pair", [egressLabel.member]: "m1" };
    const create = docker.createNetwork.bind(docker);
    docker.createNetwork = async (spec) => { await create(spec); throw new Error("synthetic-client-timeout"); };
    await expect(networks.open(undefined, labels)).rejects.toThrow("synthetic-client-timeout");
    docker.createNetwork = create;
    await expect(networks.open(undefined, labels)).rejects.toMatchObject({ reason: "capacity" });
    expect(await networks.remove({ id: "never-seen", subnet: "10.250.0.0/29" })).toBe(true);
    await expect(networks.open(undefined, labels)).rejects.toMatchObject({ reason: "capacity" });
    expect(await networks.teardown(`${egressOwnerLabel}=${config.owner}`)).toBe(true);
    await expect(networks.open(undefined, labels)).resolves.toMatchObject({ subnet: "10.250.0.0/29" });
  });

  it("sweeps on the timer an owner-labelled object with no incarnation and one the daemon made after its create gave up, keeping the live pair", async () => {
    const { docker, egress, driver, online, egressObjects } = await setup();
    await driver.exec(online());
    const unlabelled = docker.addBox({ [egressOwnerLabel]: config.owner });
    const late = docker.addBox({ [egressOwnerLabel]: config.owner, [egressLabel.pair]: "synthetic-pair", [egressLabel.incarnation]: egress.incarnation });
    // A member create that gave up while the pair had an earlier proxy, appearing once the pair is live again.
    const proxy = [...docker.boxes.values()].find((box) => box.labels[egressLabel.member] === "proxy")!;
    const stale = docker.addBox({ ...proxy.labels, [egressLabel.member]: "0a0b0c0d", [egressLabel.generation]: "earlier-proxy" });
    // The live pair's own labels and generation, but no incarnation: only the incarnation rule removes it.
    const noIncarnation = Object.fromEntries(Object.entries(proxy.labels).filter(([key]) => key !== egressLabel.incarnation));
    const copied = docker.addBox({ ...noIncarnation, [egressLabel.member]: "0e0f0a0b" });
    await egress.tick();
    expect([...[unlabelled, late, stale, copied].map((id) => docker.boxes.has(id)), egressObjects().length]).toEqual([false, false, false, false, 1]);
    await expect(driver.exec(online())).resolves.toMatchObject({ exitCode: 0 });
  });
});
