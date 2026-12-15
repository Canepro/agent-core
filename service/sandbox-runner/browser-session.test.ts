import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, type Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionFacts, sessionNetwork } from "./browser-session.ts";
import { assertHardenedSession, type ContainerCreateSpec, egressOwnerLabel, endsLabel, instanceLabel, ownerLabel, sessionOwner, sessionSpec } from "./docker-spec.ts";
import { Egress } from "./egress-lease.ts";
import { readEgressSettings, upstreamNetwork, dockerEgressPlane } from "./egress-network.ts";
import { egressPolicy } from "../workspace/egress-policy.ts";
import { BoxDriver } from "./driver.ts";
import { verifiedLine } from "./fingerprint.ts";
import { type BrowserAction, browserAct, browserAnswer, lineBytes } from "./browser-protocol.ts";
import { deriveRequestKey, deriveResponseKey, doctorSchema } from "./protocol.ts";
import { browserState } from "../workspace/browser-state.ts";
import { browserRunner } from "../workspace/browser.ts";
import { sha256 } from "../workspace/call.ts";
import { rpcClient } from "./rpc-client.ts";
import { createRpcServer, listenRunner } from "./rpc.ts";
import { FakeDocker, testConfig, testImage } from "./test/fake-docker.ts";
import { refusedBrowserUrls } from "./test/refused-browser-urls.ts";
import { png } from "./test/viewport.ts";

const conversation = { agentId: "agent", roomId: "room", threadId: "thread" };
const files = [{ path: "sub/index.html", data: "b2s=" }], open = { conversation, files, page: "sub/index.html" }, siteUrl = "http://127.0.0.1:8080/x";
const page = { generation: 1, title: "", path: "/" };
const snapshot = { tool: "browser_snapshot" } as const;
const read = { ...page, snapshot: "ok", elements: { "@e1": { role: "button", name: "Save" } } };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

class Box extends FakeDocker {
  reply: (action: BrowserAction) => unknown = a => a.tool === "browser_snapshot" ? read : a.tool === "browser_screenshot" ? { ...page, png: png.toString("base64") } : page;
  stream?: Duplex;
  output?: Writable;
  async attachSession(id: string, output: Writable, error: Writable) {
    this.output = output;
    if (this.runtimeMatches) error.write(verifiedLine + "\n");
    const stream = new Duplex({ read() { /* replies use the Docker output pipe */ }, write: (chunk: Buffer, _, done) => {
      const action = JSON.parse(chunk.toString()) as BrowserAction | { tool: "browser_close" };
      if (action.tool === "browser_close") void this.killContainer(id);
      else {
        const result = this.reply(action);
        if (typeof result === "string") output.write(result);
        else if (result !== undefined) output.write(JSON.stringify(result) + "\n");
      }
      done();
    } });
    if (!this.runtimeMatches) this.boxes.get(id)!.exited.push(() => stream.emit("end"));
    this.stream = stream;
    return stream;
  }
}

// `online`: the runner's own egress (ADR 0081) on the fake daemon, and a host probe that lists runsc unless told not to.
async function setup(sweep?: () => Promise<unknown>, online?: { runsc?: boolean; env?: Record<string, string> }) {
  const root = await mkdtemp(join(tmpdir(), "browser-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const config = testConfig({ SANDBOX_RUNNER_BROWSER_IMAGE: testImage, SANDBOX_RUNNER_WORKSPACE_ROOT: root,
    SANDBOX_RUNNER_BROWSER_IDLE_SECONDS: "30", SANDBOX_RUNNER_BROWSER_SESSION_SECONDS: "60", ...online?.env });
  const docker = new Box(), image = { id: testImage, ref: testImage, inheritedEnvKeys: [] };
  let egress: Egress | undefined;
  if (online) {
    await docker.createNetwork({ Name: upstreamNetwork, Driver: "bridge", Internal: false, Attachable: false, EnableIPv6: false, IPAM: { Driver: "default", Config: [{ Subnet: "172.30.0.0/24" }] }, Options: { "com.docker.network.bridge.enable_icc": "false" }, Labels: {} });
    const settings = { SANDBOX_RUNNER_EGRESS_IMAGE: "egress@sha256:" + "b".repeat(64), SANDBOX_RUNNER_EGRESS_RESOLVERS: "9.9.9.9:53", SANDBOX_RUNNER_EGRESS_DENY_CIDRS: "none" };
    egress = new Egress(readEgressSettings(settings, "full"), dockerEgressPlane(docker, readEgressSettings(settings, "full").pool, config.owner), { owner: config.owner, image: { ref: settings.SANDBOX_RUNNER_EGRESS_IMAGE, id: "sha256:" + "b".repeat(64), inheritedEnvKeys: [] }, limits: config.limits, actionSeconds: 60 });
    await egress.sweep(true);
    await egress.probe();
  }
  docker.behaviour.hang = true;
  const probe = online && (() => Promise.resolve({ docker: true, runsc: online.runsc ?? true, kvm: false, seccomp: true }));
  const driver = new BoxDriver({ config, docker, image, browserImage: image, sweep, ...probe && { probe } }, egress);
  cleanups.push(() => driver.drain());
  const gone = async () => {
    await vi.waitFor(() => { expect(docker.boxes.size).toBe(0); });
    await vi.waitFor(async () => { expect(await readdir(join(root, "_browser-sessions"))).toEqual([]); });
    expect(docker.calls).toContain("inspectContainer");
  };
  const policy = egress && egressPolicy({ internet: "full", files: false, commandLine: false }, { runnerRevision: egress.revision, engineRevision: "0".repeat(64) });
  const web = egress && policy && { conversation, url: "https://docs.example.org/a?b=1", egress: policy, incarnation: egress.incarnation, egressEpoch: 1 };
  const egressObjects = () => [...[...docker.boxes.values()].filter(box => box.labels[egressOwnerLabel] === config.owner), ...[...docker.networks.values()].filter(one => one.spec.Name !== upstreamNetwork)];
  return { driver, sessions: driver.sessions, config, root, docker, gone, egress: egress!, web: web!, egressObjects };
}

it("serves signed browser verbs, rejects out-of-site navigation and blocks invalid copies before staging", async () => {
  const { sessions, root, docker, gone, config } = await setup();
  const keys = { requestKey: deriveRequestKey("test"), responseKey: deriveResponseKey("test") };
  const unused = async (): Promise<never> => { throw new Error("unused"); };
  const server = createRpcServer(keys, { concurrency: config.concurrency, sessions, exec: unused, render: unused, doctor: unused });
  const address = "unix:" + join(root, "rpc.sock");
  await listenRunner(server, address);
  cleanups.push(() => new Promise<void>(resolve => server.close(() => { resolve(); })));
  const client = rpcClient(address, keys, 5000).browser;
  for (const path of ["/x", "x//y", "./x", "x/../y", "x\0", "a\\b", "a/b/c/d/e/f/g/x", "sub", open.page, open.page + "/nested"]) {
    await expect(client.open({ conversation, files: [...files, { path, data: "" }] })).rejects.toMatchObject({ verified: true });
  }
  await expect(client.open({ conversation, files: Array.from({ length: 201 }, (_, i) => ({ path: String(i), data: "" })) })).rejects.toMatchObject({ verified: true });
  await expect(client.open({ ...open, page: "%2e%2e/x" })).rejects.toMatchObject({ reason: "page-outside-site" });
  expect(await readdir(root)).toEqual(["rpc.sock"]);
  const { sessionId, network } = await client.open({ ...open, files: [...files, { path: "large", data: Buffer.alloc(70000).toString("base64") }] });
  expect(network).toBe("none");
  const stage = docker.created[0]!.HostConfig.Mounts[0]!.Source;
  expect(await readFile(join(stage, open.page), "utf8")).toBe("ok");
  expect((await stat(join(stage, open.page))).mode & 0o777).toBe(0o600);
  for (const url of refusedBrowserUrls) {
    await expect(client.act({ conversation, sessionId, action: { tool: "browser_goto", url } })).rejects.toMatchObject({ reason: "page-outside-site", verified: true });
  }
  for (const value of [[], "", "x".repeat(201)]) {
    await expect(client.act({ conversation, sessionId, action: { tool: "browser_select", generation: 1, ref: "@e1", value: value as string } })).rejects.toMatchObject({ verified: true });
  }
  expect(await client.act({ conversation, sessionId, action: snapshot })).toEqual(read);
  expect(await client.close({ conversation, sessionId })).toEqual({ closed: 1 });
  await gone();
});

it("keeps one independent lease, spends only dispatched actions and retires the old session id", async () => {
  const { sessions, docker, gone } = await setup();
  const old = await sessions.open(open);
  await expect(sessions.open({ ...open, conversation: { ...conversation, threadId: "other" } })).rejects.toMatchObject({ reason: "capacity" });
  const { sessionId } = await sessions.open(open);
  const act = (action: BrowserAction) => sessions.act({ conversation, sessionId, action });
  await expect(sessions.act({ conversation, sessionId: old.sessionId, action: snapshot })).rejects.toMatchObject({ reason: "session-ended" });
  for (let i = 0; i < 10; i++) await act({ tool: "browser_screenshot" });
  await expect(act({ tool: "browser_screenshot" })).rejects.toMatchObject({ reason: "screenshots-used" });
  for (const error of ["page-changed", "element-changed", "action-failed"]) {
    docker.reply = () => error === "action-failed" ? { ...page, error } : { generation: 2, error };
    expect(await act({ tool: "browser_click", generation: 1, ref: "@e1" })).toMatchObject({ error });
  }
  docker.reply = () => read;
  for (let i = 14; i < 60; i++) expect(await act(snapshot)).toEqual(read);
  await expect(act(snapshot)).rejects.toMatchObject({ reason: "actions-used" });
  await gone();
});

it.each(["idle", "hard", "timeout", "policy", "crash", "drain", "overflow", "gate-refused", "bad-png"])("removes the box and copy on %s without relying on driver timers", async reason => {
  const { sessions, driver, docker, gone } = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const { sessionId } = await sessions.open(open);
  const act = (action: BrowserAction = snapshot) => sessions.act({ conversation, sessionId, action });
  if (reason === "policy") await sessions.close({ agentId: conversation.agentId });
  else if (reason === "drain") await driver.drain();
  else if (reason === "crash") docker.stream!.destroy();
  else if (reason === "idle") await vi.advanceTimersByTimeAsync(30001);
  else if (reason === "hard") {
    for (let i = 0; i < 2; i++) { await vi.advanceTimersByTimeAsync(21000); await act(); }
    await vi.advanceTimersByTimeAsync(18001);
  } else if (reason === "timeout") {
    docker.reply = () => undefined;
    const pending = expect(act()).rejects.toMatchObject({ reason: "timeout" });
    await vi.advanceTimersByTimeAsync(20001);
    await pending;
  } else {
    docker.reply = () => reason === "overflow" ? "x".repeat(lineBytes + 1) : reason === "bad-png" ? { ...page, png: "eA==" } : { generation: 1, error: reason };
    await expect(act(reason === "bad-png" ? { tool: "browser_screenshot" } : snapshot)).rejects.toMatchObject({ reason: "runner-failed" });
  }
  vi.useRealTimers();
  await gone();
  await expect(act()).rejects.toMatchObject({ reason: "session-ended" });
});

it("keeps ownership separate through sweeps and removes even a leaked lease after the grace period", async () => {
  const { sessions, driver, docker, config } = await setup();
  const { sessionId } = await sessions.open(open);
  const box = [...docker.boxes.values()][0]!;
  box.created -= 200;
  const foreign = docker.addBox({ ...box.labels, [instanceLabel]: "other" });
  const command = driver.exec({ conversation, files: false, command: "true" });
  await vi.waitFor(() => { expect(docker.boxes.size).toBe(3); });
  await new BoxDriver({ config, docker, image: { id: testImage, ref: testImage, inheritedEnvKeys: [] } }).reap();
  const orphan = docker.addBox({ ...box.labels, [endsLabel]: String(Number(box.labels[endsLabel]) - 1) });
  await sessions.reap();
  expect.soft(docker.boxes.has(orphan)).toBe(false);
  expect.soft(docker.boxes.size).toBe(3);
  await docker.killContainer([...docker.boxes.values()].find(b => b.labels[ownerLabel])!.id);
  await command;
  expect(await sessions.act({ sessionId, conversation, action: snapshot })).toEqual(read);
  for (const id of [box.id, foreign]) docker.boxes.get(id)!.labels[endsLabel] = String(Math.floor(Date.now() / 1000) - 61);
  await sessions.reap();
  expect(docker.boxes.size).toBe(0);
});

it("keeps a file preview's box through a sweep while it runs, and stops it on drain", async () => {
  const { sessions, docker } = await setup();
  const html = Buffer.from("<!doctype html><title>preview</title>").toString("base64");
  // The screenshot is held, so the preview is mid-flight while the sweep runs.
  let shot: (() => void) | undefined;
  docker.reply = a => a.tool === "browser_screenshot" ? (shot = () => { docker.output?.write(JSON.stringify({ ...page, png: png.toString("base64") }) + "\n"); }, undefined) : page;
  const preview = sessions.preview({ conversation, kind: "html", page: html });
  await vi.waitFor(() => { expect(shot).toBeDefined(); });
  await sessions.reap();
  expect(docker.boxes.size).toBe(1);
  shot?.();
  expect((await preview).png).toBe(png.toString("base64"));
  // A second preview in flight when the runner drains is stopped with the pool's sessions.
  shot = undefined;
  const second = sessions.preview({ conversation, kind: "html", page: html }).catch((error: unknown) => error);
  await vi.waitFor(() => { expect(shot).toBeDefined(); });
  await sessions.drain();
  await second;
  await vi.waitFor(() => { expect(docker.boxes.size).toBe(0); });
});

it("admits only the exact offline plan and refuses writes on unknown or online specs", () => {
  const plan = { ...testConfig(), imageId: testImage, inheritedEnvKeys: [], instance: "instance", conversation: "key",
    stage: "/stage", idle: 30, ends: Math.floor(Date.now() / 1000) + 59, lifetime: 60 };
  const spec = sessionSpec(plan);
  assertHardenedSession(spec, plan);
  expect(spec.Env).toContain("HOME=/tmp");
  expect(sessionNetwork(spec)).toBe("none");
  const changes: ((s: ContainerCreateSpec) => void)[] = [
    s => { s.Labels[ownerLabel] = plan.owner; }, s => { Reflect.deleteProperty(s.Labels, sessionOwner); }, s => { Reflect.deleteProperty(s.Labels, endsLabel); },
    s => { s.OpenStdin = false; }, s => { s.AttachStdin = false; }, s => { s.StdinOnce = false; }, s => { s.Cmd = ["other"]; },
    s => { s.HostConfig.CapDrop = []; }, s => { s.HostConfig.Mounts = []; },
  ];
  for (const change of changes) {
    const copy = structuredClone(spec);
    change(copy);
    expect(() => { assertHardenedSession(copy, plan); }).toThrow();
  }
  for (const ends of [0, plan.ends + 100]) {
    const invalid = { ...plan, ends };
    expect(() => { assertHardenedSession(sessionSpec(invalid), invalid); }).toThrow();
  }
  for (const value of [null, { HostConfig: spec.HostConfig }, { NetworkDisabled: true }, { ...spec, HostConfig: { NetworkMode: "bridge" } },
    { ...spec, NetworkingConfig: { EndpointsConfig: { net: {} } } }, { get HostConfig() { throw new Error(); } }]) expect(sessionNetwork(value)).toBe("online");
  // Red 4: an online plan needs a dotted-quad proxy address, and gVisor unless the operator opted in.
  const place = { network: "net", proxyIp: "10.250.0.2", memberIp: "10.250.0.3", labels: {} }, online = { ...plan, place };
  for (const [bad, optIn] of [[online, false], [{ ...online, place: { ...place, proxyIp: "10.250.0.02" } }, true]] as const) expect(() => { assertHardenedSession(sessionSpec(bad), bad, optIn); }).toThrow();
  assertHardenedSession(sessionSpec(online), online, true);
  expect(() => testConfig({ SANDBOX_RUNNER_BROWSER_IMAGE: testImage, SANDBOX_RUNNER_WORKSPACE_ROOT: "/w", SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION: "runc" })).toThrow("setting-invalid: SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION");
});

describe("an online session (ADR 0071 amendment)", () => {
  it("red 1, 3: has no files on its member network, writes no line before exactly the proxy and the box are members, and keeps to https hosts", async () => {
    const { sessions, docker, web, egressObjects } = await setup(undefined, {});
    let seen: string[] = [];
    docker.reply = vi.fn((a: BrowserAction) => { seen = [...docker.calls]; return a.tool === "browser_snapshot" ? read : page; });
    const { sessionId, network } = await sessions.open(web);
    const spec = docker.created.find(box => box.OpenStdin)!;
    expect([network, spec.HostConfig.Mounts, spec.HostConfig.DnsSearch, /^exec node \S+ \d+ \d+ \d+\.\d+\.\d+\.\d+$/.test(spec.Cmd[0]!)]).toEqual(["online", [], ["."], true]);
    expect(seen.lastIndexOf("inspectNetwork")).toBeGreaterThan(seen.lastIndexOf("startContainer"));
    for (const url of ["javascript:alert(1)", "data:text/html,x", "http://docs.example.org/", "https://1.2.3.4/", "https://u:p@docs.example.org/", "https://docs.example.org/#x", siteUrl]) {
      await expect(sessions.act({ conversation, sessionId, action: { tool: "browser_goto", url } })).rejects.toMatchObject({ reason: "page-outside-site" });
    }
    await expect(sessions.act({ conversation, sessionId, action: { tool: "browser_click", generation: 1, ref: "@e1" } })).rejects.toMatchObject({ reason: "page-outside-site" });
    await expect(sessions.open({ ...web, files })).rejects.toMatchObject({ reason: "runner-failed" });
    docker.reply = vi.fn(() => page);
    const start = docker.startContainer.bind(docker);
    docker.startContainer = async id => {
      await start(id);
      const network = [...docker.networks.values()].find(one => one.connected.size > 0 && one.spec.Name !== upstreamNetwork);
      if (network !== undefined && docker.boxes.get(id)?.spec.OpenStdin === true) network.connected.set(docker.addBox({}), "10.250.0.9");
    };
    await expect(sessions.open(web)).rejects.toMatchObject({ reason: "isolation-unavailable" });
    expect(docker.reply).not.toHaveBeenCalled();
    expect(egressObjects()).toEqual([]);
  });

  it("red 2: an offline open tears the conversation's egress down before its box; below the epoch floor an open or action is refused; a session ends with its lease", async () => {
    const { sessions, docker, egress, web, egressObjects } = await setup(undefined, { env: { SANDBOX_RUNNER_BROWSER_SESSION_SECONDS: "3600" } });
    const started = Math.floor(Date.now() / 1000), { sessionId } = await sessions.open(web);
    await (await egress.enter(conversation, { egress: web.egress, egressEpoch: 2 }))?.finished();
    await expect(sessions.act({ conversation, sessionId, action: snapshot })).rejects.toMatchObject({ reason: "policy-stale" });
    await expect(sessions.open(web)).rejects.toMatchObject({ reason: "policy-stale" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 30 * 60_000);
    await sessions.open({ ...web, egressEpoch: 2 });
    expect(Number(docker.created.filter(box => box.OpenStdin).at(-1)!.Labels[endsLabel])).toBeLessThanOrEqual(started + 3600 + 1);
    await sessions.open(open);
    expect(docker.calls.lastIndexOf("removeNetwork")).toBeLessThan(docker.calls.lastIndexOf("createContainer"));
    expect(egressObjects()).toEqual([]);
  });

  it("red 4: refuses a URL open without runsc before any box, and runs it on the operator's opt-in", async () => {
    const plain = await setup(undefined, { runsc: false });
    await expect(plain.sessions.open(plain.web)).rejects.toMatchObject({ reason: "online-isolation" });
    expect(plain.docker.calls).not.toContain("createContainer");
    const optIn = await setup(undefined, { runsc: false, env: { SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION: "container" } });
    expect((await optIn.sessions.open(optIn.web)).network).toBe("online");
  });

  it("red 5: a revoke during setup leaves no browser, proxy or network and sends no line", async () => {
    const { sessions, docker, egress, web, egressObjects } = await setup(undefined, {});
    const start = docker.startContainer.bind(docker);
    let revoked: Promise<number> | undefined;
    docker.startContainer = async id => { await start(id); if (docker.boxes.get(id)?.spec.OpenStdin === true) revoked ??= egress.revoke(conversation.agentId, 5); };
    docker.reply = vi.fn(() => page);
    await expect(sessions.open(web)).rejects.toMatchObject({ reason: "policy-stale" });
    await revoked;
    expect(docker.reply).not.toHaveBeenCalled();
    expect([docker.boxes.size, egressObjects()]).toEqual([0, []]);
  });
});

it("rejects unusable and overlong card facts", () => {
  for (const elements of [{ "@e1": { role: "button" } }, { "@e1": { role: "button", name: "x".repeat(81) } },
    Object.fromEntries(Array.from({ length: 201 }, (_, i) => ["@e" + String(i), { role: "button", name: "" }]))]) {
    expect(browserAnswer.safeParse({ ...read, elements }).success).toBe(false);
  }
});

it("holds capacity until confirmed cleanup, then admits another copy", async () => {
  const { sessions, docker, gone } = await setup();
  const { sessionId } = await sessions.open(open);
  docker.keepRemoved = true;
  await expect(sessions.close({ conversation, sessionId })).rejects.toMatchObject({ reason: "cleanup-unconfirmed" });
  const other = { ...open, conversation: { ...conversation, threadId: "other" } };
  await expect(sessions.open(other)).rejects.toMatchObject({ reason: "capacity" });
  docker.keepRemoved = false;
  await sessions.reap();
  await gone();
  await sessions.open(other);
});

it("does not let a replacement outlive a policy close in flight", async () => {
  const { sessions, gone } = await setup();
  await sessions.open(open);
  const pending = expect(sessions.open(open)).rejects.toMatchObject({ reason: "session-ended" });
  await sessions.close({ agentId: conversation.agentId });
  await pending;
  await gone();
});

it("keeps frame-qualified references from the driver linked to the same element on a click", () => {
  const element = read.elements["@e1"];
  for (const ref of ["@f0e4", "@f4", "@e", "@fe4", "@f1e2x"]) {
    const answer = browserAnswer.safeParse({ ...read, elements: { [ref]: element } });
    const click = browserAct.safeParse({ conversation, sessionId: "a".repeat(32), action: { tool: "browser_click", generation: 1, ref } });
    expect(answer.success && "elements" in answer.data && answer.data.elements[ref]).toEqual(ref === "@f0e4" ? element : false);
    expect(click.success).toBe(ref === "@f0e4");
  }
});

it("sweeps past stuck session removals and still drains the other boxes", async () => {
  const renderSweep = vi.fn(async () => 0);
  const { sessions, docker, driver, root, config } = await setup(renderSweep);
  const { sessionId } = await sessions.open(open);
  const first = [...docker.boxes.keys()][0]!;
  const labels = { [sessionOwner]: "sandbox-runner", [instanceLabel]: "foreign", [endsLabel]: "1" };
  const stuck = docker.addBox(labels), orphan = docker.addBox(labels);
  const remove = docker.removeContainer.bind(docker);
  docker.removeContainer = async id => { if (id !== first && id !== stuck) await remove(id); };
  await expect(sessions.close({ conversation, sessionId })).rejects.toMatchObject({ reason: "cleanup-unconfirmed" });
  await sessions.open({ ...open, conversation: { ...conversation, agentId: "other" } });
  const stale = join(root, "_browser-sessions", "1-" + "a".repeat(32));
  await mkdir(stale);
  await driver.start();
  expect(docker.boxes.has(orphan)).toBe(false);
  expect(renderSweep).toHaveBeenCalledOnce();
  await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await sessionFacts(config, docker, driver.browserImage, sessions.cleanupPending)).toMatchObject({ browserSessions: true, sessionCleanupPending: 2 });
  await expect(driver.drain()).resolves.toBe(0);
  expect([...docker.boxes.keys()]).toEqual([first, stuck]);
});

it("allows the driver to start slowly before the first navigation uses its own budget", async () => {
  const { sessions, docker } = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  docker.reply = vi.fn(() => undefined);
  const result = expect(sessions.open(open)).resolves.toMatchObject({ answer: page });
  await vi.waitFor(() => { expect(docker.reply).toHaveBeenCalled(); });
  // The first goto waits in the driver's input queue through startup, then navigation runs.
  await vi.advanceTimersByTimeAsync(14_000 + 13_000);
  docker.output!.write(JSON.stringify(page) + "\n");
  await result;
});

it("reports an outside close to the pending action and counts simultaneous closes only once", async () => {
  const { sessions, docker } = await setup();
  const { sessionId } = await sessions.open(open);
  docker.reply = vi.fn(() => undefined);
  const pending = expect(sessions.act({ conversation, sessionId, action: snapshot })).rejects.toMatchObject({ reason: "session-ended" });
  await vi.waitFor(() => { expect(docker.reply).toHaveBeenCalled(); });
  const close = () => sessions.close({ conversation, sessionId });
  expect(await Promise.all([close(), close()])).toEqual([{ closed: 1 }, { closed: 0 }]);
  await pending;
});

it("offers sessions in the doctor only with the admitted image, a workspace and an attach transport", async () => {
  const { config, docker, driver } = await setup();
  const image = driver.browserImage;
  expect(await sessionFacts(config, docker, image)).toStrictEqual({ browser: true, browserSessions: true, browserOnlineIsolation: "gvisor", stoppedSessions: 0 });
  const optIn = { ...config, browser: { ...config.browser!, onlineIsolation: "container" as const } };
  expect((await sessionFacts(optIn, docker, image)).browserOnlineIsolation).toBe("container");
  expect((await sessionFacts({ ...optIn, isolation: "gvisor" }, docker, image)).browserOnlineIsolation).toBe("gvisor");
  expect((await sessionFacts({ ...optIn, isolation: "microvm" }, docker, image)).browserOnlineIsolation).toBeUndefined();
  expect((await sessionFacts({ ...config, browser: undefined }, docker, image)).browserOnlineIsolation).toBeUndefined();
  docker.failures.set("listContainers", new Error());
  expect(await sessionFacts(config, docker, image, 0)).toStrictEqual({ browser: true, browserSessions: false, browserOnlineIsolation: "gvisor", sessionCleanupPending: 0 });
  docker.failures.delete("listContainers");
  expect((await sessionFacts(config, docker, undefined)).browserSessions).toBe(false);
  expect((await sessionFacts({ ...config, workspaceRoot: undefined }, docker, image)).browserSessions).toBe(false);
  expect((await sessionFacts(config, new FakeDocker(), image)).browserSessions).toBe(false);
  docker.images.clear();
  expect((await sessionFacts(config, docker, image)).browserSessions).toBe(false);
});

it("refuses further opens without creating a session box after the entrypoint exits 119", async () => {
  const { sessions, docker, gone } = await setup();
  docker.runtimeMatches = false;
  for (let i = 0; i < 2; i++) await expect(sessions.open(open)).rejects.toMatchObject({ reason: "isolation-unavailable" });
  await gone();
  expect(docker.created.filter(box => box.OpenStdin)).toHaveLength(1);
});

const health = { isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "test", browser: true } as const;

it("session-digest: accepts at most eight digests and never raw ids in the doctor", () => {
  const parse = (liveSessions: string[]) => doctorSchema.safeParse({ ...health, liveSessions }).success;
  const full = Array.from({ length: 8 }, (_, i) => sha256(String(i)));
  expect([parse(full), parse([...full, sha256("9")]), parse(["a".repeat(32)])]).toEqual([true, false, false]);
  expect([undefined, "gvisor", "container", "runc", "microvm"].map(value => doctorSchema.safeParse({ ...health, ...(value === undefined ? {} : { browserOnlineIsolation: value }) }).success)).toEqual([true, true, true, false, false]);
});

it("session-idle: the next doctor read drops a timed-out lease without another session action", async () => {
  const { sessions, config, driver, docker, gone } = await setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const { sessionId } = await sessions.open(open);
  const doctor = async () => ({ ...health, ...await sessionFacts(config, docker, driver.browserImage, 0, sessions.liveSessions) });
  const engine = browserRunner({ doctor } as Parameters<typeof browserRunner>[0], () => undefined, 40000);
  engine.pages?.set("one", { agentId: "agent", sessionId, roomId: "room", folder: ".", generation: 1, path: "/", room: false, elements: {} });
  const count = () => browserState({ agentId: "agent", browser: engine, approvalPolicy: () => ({ browser: "ask" }), reach: () => "thread", hasConnectors: () => false }).sessions.open;
  expect((await doctor()).liveSessions).toEqual([sha256(sessionId)]);
  await vi.advanceTimersByTimeAsync(30001);
  await gone();
  expect(count()).toBe(1);
  await vi.advanceTimersByTimeAsync(9999);
  expect(count()).toBe(0);
});
