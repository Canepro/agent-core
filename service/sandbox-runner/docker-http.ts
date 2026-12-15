import Docker from "dockerode";
import { Duplex, Writable } from "node:stream";
import { type ContainerCreateSpec, egressOwnerLabel, ownerLabel, sessionOwner } from "./docker-spec.ts";

// The runner's only route to the Docker daemon: a thin wrapper over dockerode on one Unix socket, pinned to Engine API
// v1.45. It exposes only what a disposable box needs. There is no pull, image create, build or exec here, so
// nothing a request sends can make the daemon fetch or build an image. Every call carries its own deadline.

export interface ImageFacts {
  id: string; envKeys: string[]; volumes: number;
  /** When the image was built (its `Created`), when the daemon gives one. */
  created?: string | undefined;
  runnerLabels?: boolean;
  browserDriver?: boolean;
}
export interface ContainerFacts { id: string; running: boolean }
/** A listed box: its id, its labels and the daemon's own creation time in Unix seconds. */
export interface ListedContainer { id: string; labels: Record<string, string>; created: number; state?: string }
export interface Output { stdout: Buffer; stderr: Buffer; truncated: boolean }

export interface DockerTransport {
  ping(): Promise<void>;
  /** The daemon's runtimes, its `SecurityOptions` entries such as `name=seccomp,profile=builtin`, its version and its default address pools. */
  info(): Promise<{ runtimes: string[]; securityOptions: string[]; version: string; pools: string[] }>;
  /** Undefined when the image is not on this host; it is never pulled. */
  inspectImage(ref: string): Promise<ImageFacts | undefined>;
  createContainer(name: string, spec: ContainerCreateSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  /** The exit code, once the container stops or `signal` aborts. */
  waitContainer(id: string, signal: AbortSignal): Promise<number>;
  killContainer(id: string): Promise<void>;
  attachSession?(id: string, output: Writable, error: Writable): Promise<Duplex>;
  /**
   * Attaches to a created box before it starts. `done` settles when the box's output ends: stdout and stderr, each
   * cut at `capBytes` as it is read (the rest is drained and dropped), or what arrived before `signal` aborted.
   */
  attachOutput(id: string, capBytes: number, signal: AbortSignal): Promise<{ done: Promise<Output> }>;
  removeContainer(id: string, options: { force: true; v: true }): Promise<void>;
  /** Undefined once the daemon answers 404. */
  inspectContainer(id: string): Promise<ContainerFacts | undefined>;
  listContainers(label: string): Promise<ListedContainer[]>;
}

/** ADR 0081's user network, as the runner creates it (POST /networks/create). */
export interface NetworkCreateSpec {
  Name: string; Driver: "bridge"; Internal: boolean; Attachable: false; EnableIPv6: false;
  IPAM: { Driver: "default"; Config: { Subnet: string }[] }; Options: Record<string, string>; Labels: Record<string, string>;
}
/** A network as the daemon reports it; `members` are its endpoints with their IPv4 addresses, prefix dropped. */
export interface NetworkFacts {
  id: string; name: string; driver: string; internal: boolean; attachable: boolean; ipv6: boolean; options: Record<string, string>;
  labels: Record<string, string>; subnets: string[]; gateways: string[]; members: { id: string; ipv4: string }[];
}
/** The calls only online boxes need (ADR 0081): user networks, one endpoint at a fixed address, and a box's stdin. */
export interface EgressTransport {
  createNetwork(spec: NetworkCreateSpec): Promise<string>;
  /** Undefined once the daemon answers 404. */
  inspectNetwork(id: string): Promise<NetworkFacts | undefined>;
  connectNetwork(network: string, container: string, ipv4: string): Promise<void>;
  /** Removes one endpoint, forced; one already gone counts as removed. */
  disconnectNetwork(network: string, container: string): Promise<void>;
  /** A network already gone counts as removed. */
  removeNetwork(id: string): Promise<void>;
  listNetworks(label: string): Promise<{ id: string; name: string; labels: Record<string, string> }[]>;
  /** Attaches to a created box's stdin only; ending the stream closes it (`StdinOnce`). */
  attachInput(id: string): Promise<Writable>;
  /** A running container's first interface's byte counts (the proxy's upstream link); undefined for any other answer. */
  upstreamBytes(id: string): Promise<{ out: number; in: number } | undefined>;
}

type Signalled = (options: { abortSignal: AbortSignal }) => Promise<unknown>;
const status = (error: unknown) => (error as { statusCode?: unknown } | null)?.statusCode;
const absent = (error: unknown) => {
  if (status(error) === 404) return undefined;
  throw error;
};

/** Keeps the first `cap` bytes written to it and drops the rest. */
class Capped extends Writable {
  readonly chunks: Buffer[] = [];
  size = 0;
  dropped = false;
  readonly #cap: number;
  constructor(cap: number) {
    super();
    this.#cap = cap;
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    const room = Math.max(0, this.#cap - this.size);
    if (room > 0) this.chunks.push(chunk.subarray(0, room));
    this.size += Math.min(room, chunk.length);
    if (chunk.length > room) this.dropped = true;
    done();
  }
}

export class DockerodeTransport implements DockerTransport {
  readonly #docker: Docker;
  readonly #callMs: number;

  constructor(socketPath: string, callMs = 30_000) {
    // Only this socket: DOCKER_HOST, DOCKER_TLS_VERIFY and DOCKER_CLIENT_TIMEOUT in the environment change nothing.
    this.#docker = new Docker({ socketPath, host: undefined, port: undefined, protocol: "http", timeout: undefined, version: "v1.45" });
    this.#callMs = callMs;
  }

  #signal() {
    return AbortSignal.timeout(this.#callMs);
  }

  async ping() {
    await (this.#docker.ping.bind(this.#docker) as unknown as Signalled)({ abortSignal: this.#signal() });
  }

  async info() {
    const info = await (this.#docker.info.bind(this.#docker) as unknown as Signalled)({ abortSignal: this.#signal() }) as {
      Runtimes?: Record<string, unknown>; SecurityOptions?: unknown; ServerVersion?: unknown; DefaultAddressPools?: unknown };
    const strings = (list: unknown) => Array.isArray(list) ? list.filter((one): one is string => typeof one === "string") : [];
    const pools = strings(Array.isArray(info.DefaultAddressPools) ? info.DefaultAddressPools.map((pool) => (pool as { Base?: unknown } | null)?.Base) : []);
    return { runtimes: Object.keys(info.Runtimes ?? {}), securityOptions: strings(info.SecurityOptions), version: String(info.ServerVersion), pools };
  }

  async inspectImage(ref: string) {
    const options = { abortSignal: this.#signal() } as unknown as Docker.ImageInspectOptions;
    const image = await this.#docker.getImage(ref).inspect(options).catch(absent);
    if (image === undefined) return undefined;
    const env = (image.Config as { Env?: string[] | null }).Env ?? [];
    const volumes = Object.keys((image.Config as { Volumes?: Record<string, unknown> | null }).Volumes ?? {}).length;
    const labels = (image.Config as { Labels?: Record<string, string> | null }).Labels;
    const runnerLabels = [ownerLabel, sessionOwner, egressOwnerLabel].some(key => labels?.[key] !== undefined);
    return { runnerLabels, browserDriver: labels?.["io.rocketchat.agent-core.browser-driver"] === "1", id: image.Id, envKeys: env.map((entry) => entry.split("=")[0] ?? ""), volumes, ...(typeof image.Created === "string" ? { created: image.Created } : {}) };
  }

  async createContainer(name: string, spec: ContainerCreateSpec) {
    return (await this.#docker.createContainer({ ...spec, name, abortSignal: this.#signal() })).id;
  }

  async startContainer(id: string) {
    await this.#docker.getContainer(id).start({ abortSignal: this.#signal() });
  }

  async waitContainer(id: string, signal: AbortSignal) {
    const result = await this.#docker.getContainer(id).wait({ condition: "not-running", abortSignal: signal }) as { StatusCode?: unknown };
    if (typeof result.StatusCode !== "number") throw new Error("wait-unreadable");
    return result.StatusCode;
  }

  async killContainer(id: string) {
    await this.#docker.getContainer(id).kill({ abortSignal: this.#signal() }).catch((error: unknown) => {
      if (status(error) !== 404 && status(error) !== 409) throw error;
    });
  }

  async attachSession(id: string, output: Writable, error: Writable): Promise<Duplex> {
    const cancel = new AbortController(), timer = setTimeout(() => { cancel.abort(); }, this.#callMs);
    const stream = await this.#docker.getContainer(id).attach({ stream: true, hijack: true, stdin: true, stdout: true, stderr: true,
      abortSignal: cancel.signal }).finally(() => { clearTimeout(timer); });
    if (!(stream instanceof Duplex)) throw new Error("attach-unavailable");
    this.#docker.modem.demuxStream(stream, output, error);
    return stream;
  }

  async attachOutput(id: string, capBytes: number, signal: AbortSignal) {
    const stream = await this.#docker.getContainer(id).attach({ stream: true, stdout: true, stderr: true, abortSignal: signal });
    const out = new Capped(capBytes);
    const err = new Capped(capBytes);
    const output = (cut: boolean): Output => ({ stdout: Buffer.concat(out.chunks), stderr: Buffer.concat(err.chunks), truncated: cut || out.dropped || err.dropped });
    const done = new Promise<Output>((resolve, reject) => {
      this.#docker.modem.demuxStream(stream, out, err);
      let ended = false;
      const onAbort = () => {
        (stream as { destroy?: () => void }).destroy?.();
        resolve(output(true));
      };
      const finish = (cut: boolean) => {
        signal.removeEventListener("abort", onAbort);
        resolve(output(cut));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      stream.on("end", () => { ended = true; finish(false); });
      stream.on("close", () => { finish(!ended); });
      stream.on("error", (error: Error) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve(output(true));
        else reject(error);
      });
    });
    done.catch(() => undefined);
    return { done };
  }

  async removeContainer(id: string, options: { force: true; v: true }) {
    const remove = { force: options.force, v: options.v, abortSignal: this.#signal() };
    await this.#docker.getContainer(id).remove(remove).catch(absent);
  }

  async inspectContainer(id: string) {
    const container = await this.#docker.getContainer(id).inspect({ abortSignal: this.#signal() }).catch(absent);
    return container === undefined ? undefined : { id: container.Id, running: container.State.Running };
  }

  async listContainers(label: string) {
    const listed = await this.#docker.listContainers({ all: true, filters: JSON.stringify({ label: [label] }), abortSignal: this.#signal() });
    return listed.map((container) => ({ id: container.Id, labels: container.Labels, created: container.Created, state: container.State }));
  }

  async createNetwork(spec: NetworkCreateSpec) {
    return (await this.#docker.createNetwork({ ...spec, abortSignal: this.#signal() })).id;
  }

  async inspectNetwork(id: string): Promise<NetworkFacts | undefined> {
    // dockerode's network inspect drops abortSignal, so this call goes through its modem, whose request the deadline aborts.
    const cancel = new AbortController(), timer = setTimeout(() => { cancel.abort(); }, this.#callMs);
    const network = await new Promise<Docker.NetworkInspectInfo>((resolve, reject) => {
      this.#docker.modem.dial({ path: `/networks/${id}?`, method: "GET", options: {}, abortSignal: cancel.signal, statusCodes: { 200: true, 404: "no such network", 500: "server error" } },
        (error: Error | null, data: unknown) => { if (error === null) resolve(data as Docker.NetworkInspectInfo); else reject(error); });
    }).catch(absent).finally(() => { clearTimeout(timer); });
    if (network === undefined) return undefined;
    const config = network.IPAM?.Config ?? [];
    return {
      id: network.Id, name: network.Name, driver: network.Driver, internal: network.Internal, attachable: network.Attachable, ipv6: network.EnableIPv6,
      options: network.Options ?? {}, labels: network.Labels ?? {}, subnets: config.map((one) => one.Subnet ?? ""), gateways: config.map((one) => one.Gateway ?? "").filter((one) => one !== ""),
      members: Object.entries(network.Containers ?? {}).map(([member, endpoint]) => ({ id: member, ipv4: endpoint.IPv4Address.split("/")[0] ?? "" })),
    };
  }

  async connectNetwork(network: string, container: string, ipv4: string) {
    await this.#docker.getNetwork(network).connect({ Container: container, EndpointConfig: { IPAMConfig: { IPv4Address: ipv4 } }, abortSignal: this.#signal() } as Docker.NetworkConnectOptions);
  }

  async disconnectNetwork(network: string, container: string) {
    await this.#docker.getNetwork(network).disconnect({ Container: container, Force: true, abortSignal: this.#signal() }).catch(absent);
  }

  async removeNetwork(id: string) {
    await this.#docker.getNetwork(id).remove({ abortSignal: this.#signal() }).catch(absent);
  }

  async listNetworks(label: string) {
    const listed = await this.#docker.listNetworks({ filters: JSON.stringify({ label: [label] }), abortSignal: this.#signal() } as Docker.NetworkListOptions);
    return listed.map((network) => ({ id: network.Id, name: network.Name, labels: network.Labels ?? {} }));
  }

  async attachInput(id: string): Promise<Writable> {
    // As attachSession: the deadline covers the attach only, never the open stream.
    const cancel = new AbortController(), timer = setTimeout(() => { cancel.abort(); }, this.#callMs);
    const stream = await this.#docker.getContainer(id).attach({ stream: true, hijack: true, stdin: true, stdout: false, stderr: false,
      abortSignal: cancel.signal }).finally(() => { clearTimeout(timer); });
    if (!(stream instanceof Duplex)) throw new Error("attach-unavailable");
    return stream;
  }

  async upstreamBytes(id: string) {
    const container = this.#docker.getContainer(id);
    const read = container.stats.bind(container) as unknown as (options: { stream: false; "one-shot": true; abortSignal: AbortSignal }) => Promise<{ networks?: Record<string, { rx_bytes?: unknown; tx_bytes?: unknown } | undefined> }>;
    const link = (await read({ stream: false, "one-shot": true, abortSignal: this.#signal() })).networks?.["eth0"];
    return typeof link?.tx_bytes === "number" && typeof link.rx_bytes === "number" ? { out: link.tx_bytes, in: link.rx_bytes } : undefined;
  }
}
