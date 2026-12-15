import { readRunnerConfig, type RunnerConfig } from "../admission.ts";
import type { ContainerFacts, DockerTransport, ImageFacts, ListedContainer, Output } from "../docker-http.ts";
import { Writable } from "node:stream";
import type { EgressTransport, NetworkCreateSpec, NetworkFacts } from "../docker-http.ts";
import type { ContainerCreateSpec } from "../docker-spec.ts";
import { verifiedLine } from "../fingerprint.ts";

// An in-memory Docker daemon for the runner's tests: it records every call and the exact create spec, runs no
// process, and lets a test make a box exit, hang until killed, print output, refuse removal or fail a call.

export const testImage = `sha256:${"a".repeat(64)}`;

export interface FakeBox {
  id: string;
  name: string;
  spec: ContainerCreateSpec;
  labels: Record<string, string>;
  /** Creation time in Unix seconds, as Docker lists it. */
  created: number;
  running: boolean;
  exitCode?: number;
  readonly exited: (() => void)[];
}

export interface Behaviour { exitCode: number; hang: boolean; stdout: string | Buffer; stderr: string }

const sortedKeys = (map: Record<string, string>) => Object.fromEntries(Object.entries(map).sort(([x], [y]) => x.localeCompare(y)));

export class FakeDocker implements DockerTransport {
  readonly boxes = new Map<string, FakeBox>();
  readonly calls: string[] = [];
  /** Every create spec, in order, kept after the box is removed. */
  readonly created: ContainerCreateSpec[] = [];
  readonly attachSignals: AbortSignal[] = [];
  readonly images = new Map<string, ImageFacts>([[testImage, { id: testImage, envKeys: ["PATH", "SYNTHETIC_TOKEN"], volumes: 0 }]]);
  runtimes: string[] = ["runc"];
  securityOptions: string[] = ["name=seccomp,profile=builtin"];
  version = "29.1.0";
  pools: string[] = [];
  reachable = true;
  behaviour: Behaviour = { exitCode: 0, hang: false, stdout: "", stderr: "" };
  /** Whether a box's entrypoint check finds the runtime it was promised; false is a runtime that only carries its name. */
  runtimeMatches = true;
  /** While true, remove answers success but the box stays. */
  keepRemoved = false;
  /** Errors a named call throws instead of acting. */
  readonly failures = new Map<keyof DockerTransport, Error>();
  #next = 0;

  #call(name: keyof DockerTransport): Promise<void> {
    this.calls.push(name);
    if (!this.reachable) return Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const failure = this.failures.get(name);
    if (failure !== undefined) return Promise.reject(failure);
    return Promise.resolve();
  }

  /** A box some earlier runner left behind, created at `created` Unix seconds. */
  addBox(labels: Record<string, string>, created = 0): string {
    const id = `box${String(this.#next++)}`;
    this.boxes.set(id, { id, name: id, spec: {} as ContainerCreateSpec, labels, created, running: false, exitCode: 0, exited: [] });
    return id;
  }

  async ping() { await this.#call("ping"); }
  async info() { await this.#call("info"); return { runtimes: this.runtimes, securityOptions: this.securityOptions, version: this.version, pools: this.pools }; }
  async inspectImage(ref: string) { await this.#call("inspectImage"); return this.images.get(ref); }

  async createContainer(name: string, spec: ContainerCreateSpec) {
    await this.#call("createContainer");
    const id = `box${String(this.#next++)}`;
    this.created.push(structuredClone(spec));
    this.boxes.set(id, { id, name, spec: structuredClone(spec), labels: spec.Labels, created: Math.floor(Date.now() / 1000), running: false, exited: [] });
    return id;
  }

  async startContainer(id: string) {
    await this.#call("startContainer");
    const box = this.#box(id);
    box.running = true;
    if (!this.runtimeMatches) this.#exit(box, 119);
    else if (!this.behaviour.hang) this.#exit(box, this.behaviour.exitCode);
  }

  async waitContainer(id: string, signal: AbortSignal) {
    await this.#call("waitContainer");
    const box = this.#box(id);
    if (!box.running) return box.exitCode ?? 0;
    return await new Promise<number>((resolve, reject) => {
      box.exited.push(() => { resolve(box.exitCode ?? 0); });
      signal.addEventListener("abort", () => { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
    });
  }

  async killContainer(id: string) {
    await this.#call("killContainer");
    const box = this.#box(id);
    if (box.running) this.#exit(box, 137);
  }

  async attachOutput(id: string, capBytes: number, signal: AbortSignal) {
    await this.#call("attachOutput");
    this.attachSignals.push(signal);
    const box = this.#box(id);
    const cut = (text: string | Buffer) => (typeof text === "string" ? Buffer.from(text) : text).subarray(0, capBytes);
    // The entrypoint writes its line before the command runs, and nothing at all on a mismatch.
    const stderr = () => this.runtimeMatches ? `${verifiedLine}\n${this.behaviour.stderr}` : "";
    const output = (): Output => ({
      stdout: this.runtimeMatches ? cut(this.behaviour.stdout) : Buffer.alloc(0), stderr: cut(stderr()),
      truncated: Buffer.byteLength(this.behaviour.stdout) > capBytes || Buffer.byteLength(stderr()) > capBytes || signal.aborted,
    });
    return {
      done: new Promise<Output>((resolve) => {
        box.exited.push(() => { resolve(output()); });
        if (signal.aborted) resolve(output());
        else signal.addEventListener("abort", () => { resolve(output()); }, { once: true });
      }),
    };
  }

  async removeContainer(id: string) {
    await this.#call("removeContainer");
    if (!this.keepRemoved) this.boxes.delete(id);
  }

  async inspectContainer(id: string): Promise<ContainerFacts | undefined> {
    await this.#call("inspectContainer");
    const box = this.boxes.get(id);
    return box === undefined ? undefined : { id, running: box.running };
  }

  async listContainers(label: string): Promise<ListedContainer[]> {
    await this.#call("listContainers");
    const [key, value] = label.split("=");
    return [...this.boxes.values()].filter((box) => key !== undefined && box.labels[key] === value).map((box) => ({ id: box.id, labels: box.labels, created: box.created }));
  }

  /** ADR 0081: user networks by id, endpoints added by connect, and every command an online box received on stdin. */
  readonly networks = new Map<string, { spec: NetworkCreateSpec; gateways: string[]; connected: Map<string, string> }>();
  readonly egressFailures = new Map<keyof EgressTransport, Error>();
  readonly received: string[] = [];
  /** Whether a created box that is not running already shows as a member (the daemon's behaviour is a P1 leg). */
  membersAtCreate = false;
  /** Runs on each connect, after it: a test attaches a foreign member here. */
  onConnect: ((network: string) => void) | undefined;
  /** Runs on each stdin write before it completes: a test holds it, or rejects to fail the write. */
  onWrite: (() => Promise<void>) | undefined;
  /** What a running proxy's upstream link reads; undefined is a daemon answer with no such link. */
  upstream: { out: number; in: number } | undefined = { out: 0, in: 0 };
  /** Gateways each new network reports: a daemon that ignores the isolated gateway mode. */
  newGateways: string[] = [];

  async #egress(name: keyof EgressTransport): Promise<void> {
    this.calls.push(name);
    const failure = this.egressFailures.get(name);
    if (failure !== undefined) throw failure;
    await Promise.resolve();
  }

  #network(id: string) {
    const network = this.networks.get(id) ?? [...this.networks.entries()].find(([, one]) => one.spec.Name === id)?.[1];
    if (network === undefined) throw Object.assign(new Error("no such network"), { statusCode: 404 });
    return network;
  }

  async createNetwork(spec: NetworkCreateSpec) {
    await this.#egress("createNetwork");
    const id = `net${String(this.#next++)}`;
    this.networks.set(id, { spec: structuredClone(spec), gateways: [...this.newGateways], connected: new Map() });
    return id;
  }

  async inspectNetwork(id: string): Promise<NetworkFacts | undefined> {
    await this.#egress("inspectNetwork");
    let network;
    try { network = this.#network(id); } catch { return undefined; }
    const members = [...this.boxes.values()].flatMap((box) => {
      const ip = network.connected.get(box.id) ?? (box.spec as { NetworkingConfig?: { EndpointsConfig: Record<string, { IPAMConfig?: { IPv4Address?: string } }> } }).NetworkingConfig?.EndpointsConfig[network.spec.Name]?.IPAMConfig?.IPv4Address;
      return ip !== undefined && (box.running || this.membersAtCreate || network.connected.has(box.id)) ? [{ id: box.id, ipv4: ip }] : [];
    });
    const { spec } = network;
    return { id: [...this.networks.entries()].find(([, one]) => one === network)?.[0] ?? id, name: spec.Name, driver: spec.Driver, internal: spec.Internal, attachable: spec.Attachable, ipv6: spec.EnableIPv6,
      // As the daemon: options and labels come back with their keys sorted.
      options: sortedKeys(spec.Options), labels: sortedKeys(spec.Labels), subnets: spec.IPAM.Config.map((one) => one.Subnet), gateways: network.gateways, members };
  }

  async connectNetwork(network: string, container: string, ipv4: string) {
    await this.#egress("connectNetwork");
    this.#box(container);
    this.#network(network).connected.set(container, ipv4);
    this.onConnect?.(network);
  }

  async disconnectNetwork(network: string, container: string) {
    await this.#egress("disconnectNetwork");
    this.networks.get(network)?.connected.delete(container);
  }

  async removeNetwork(id: string) {
    await this.#egress("removeNetwork");
    const found = [...this.networks.entries()].find(([key, one]) => key === id || one.spec.Name === id);
    if (found !== undefined && !this.keepRemoved) this.networks.delete(found[0]);
  }

  async listNetworks(label: string) {
    await this.#egress("listNetworks");
    const [key, value] = label.split("=");
    return [...this.networks.entries()].filter(([, one]) => key !== undefined && one.spec.Labels[key] === value).map(([id, one]) => ({ id, name: one.spec.Name, labels: one.spec.Labels }));
  }

  /** An online box's hold: the command it receives runs (and the box exits as `behaviour` says) only once stdin ends. */
  async attachInput(id: string) {
    await this.#egress("attachInput");
    const box = this.#box(id);
    const chunks: Buffer[] = [];
    return new Writable({
      write: (chunk: Buffer, _encoding, done) => { chunks.push(chunk); void (this.onWrite?.() ?? Promise.resolve()).then(() => { done(); }, done); },
      final: (done) => {
        // The hold's frame (docker-spec.ts holdFrame): token, newline, command, token; anything else runs nothing.
        const frame = Buffer.concat(chunks).toString("utf8"), cut = frame.indexOf("\n"), token = frame.slice(0, cut);
        const command = cut === 32 && frame.length > 2 * cut + 1 && frame.endsWith(token) ? frame.slice(cut + 1, -cut) : "";
        if (command !== "") this.received.push(command);
        if (box.running) this.#exit(box, command === "" ? 125 : this.behaviour.exitCode);
        done();
      },
    });
  }

  async upstreamBytes(id: string) {
    await this.#egress("upstreamBytes");
    return this.boxes.get(id)?.running === true ? this.upstream : undefined;
  }

  #box(id: string): FakeBox {
    const box = this.boxes.get(id);
    if (box === undefined) throw Object.assign(new Error("no such container"), { statusCode: 404 });
    return box;
  }

  #exit(box: FakeBox, code: number) {
    box.running = false;
    box.exitCode = code;
    for (const exited of box.exited) exited();
  }
}

/** A runner configuration from synthetic settings, with `overrides` on top. */
export function testConfig(overrides: Record<string, string> = {}): RunnerConfig {
  return readRunnerConfig({
    SANDBOX_RUNNER_IMAGE: testImage, SANDBOX_RUNNER_UID: "1000", SANDBOX_RUNNER_GID: "1000",
    SANDBOX_RUNNER_SECRET_FILE: "/run/secrets/sandbox", SANDBOX_RUNNER_LISTEN: "unix:/run/sandbox/runner.sock",
    ...overrides,
  });
}
