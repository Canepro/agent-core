import { createHash, randomBytes } from "node:crypto";
import { BlockList, isIPv4 } from "node:net";
import { SettingError } from "../setting-error.ts";
import { cidr } from "../sandbox-egress/argument.ts";
import { canonicalHost, type InternetMode, refusedPorts } from "../workspace/egress-policy.ts";
import type { DockerTransport, EgressTransport, NetworkFacts } from "./docker-http.ts";
import { assertHardenedOnline, digestPattern, egressLabel, egressOwnerLabel, type EgressPlan, egressSpec, type OnlinePlace } from "./docker-spec.ts";
import type { EgressPlane } from "./egress-lease.ts";
import { RunnerError } from "./protocol.ts";
import { removeBox } from "./session-reaper.ts";

// ADR 0081 section 5: one small Docker network per online member, holding that member and its conversation's proxy
// and nothing else. Every network is created internal, without IPv6, not attachable, with an isolated gateway, and
// checked by inspect before each attach: empty, then the proxy alone, then exactly the proxy and the member. Anything
// else refuses as `isolation-unavailable`. Teardown removes members, then the proxy, then the networks, and confirms
// each with a 404. The upstream network is the operator's, found by its fixed name. The runner's egress settings
// are read here too.

export const upstreamNetwork = "agent-core-egress-upstream";

export interface EgressSettings {
  ceiling: InternetMode; image: string | undefined; resolvers: string[]; pool: string; ports: number[];
  privateZones: string[]; denyCidrs: string[]; max: number; outBytes: number; inBytes: number; leaseMinutes: number;
}

type Env = Readonly<Record<string, string | undefined>>;
const invalid = (name: string) => new SettingError([name], `setting-invalid: ${name}`);
/** Every IPv4 range that is not the public internet: this network, private, carrier-grade NAT, loopback, link-local and
 *  metadata, reserved, documentation, benchmarking, multicast and the reserved 240/4. */
export const notPublicRanges: readonly string[] = ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3"];
const notPublic = new BlockList();
for (const range of notPublicRanges) {
  const [address = "", prefix = ""] = range.split("/");
  notPublic.addSubnet(address, Number(prefix), "ipv4");
}

/** The runner's egress settings under `ceiling` (admission.ts parses it). Above `none` the image, resolvers and deny list are required. */
export function readEgressSettings(env: Env, ceiling: InternetMode): EgressSettings {
  const list = (name: string) => (env[name] ?? "").split(",").map((one) => one.trim()).filter((one) => one !== "");
  const value = (name: string) => env[name]?.trim() ?? "";
  const count = (name: string, fallback: number, max: number) => {
    const raw = value(name);
    if (raw !== "" && (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max)) throw invalid(name);
    return raw === "" ? fallback : Number(raw);
  };
  const online = ceiling !== "none";
  const image = value("SANDBOX_RUNNER_EGRESS_IMAGE");
  if (online ? !digestPattern.test(image) : image !== "" && !digestPattern.test(image)) throw invalid("SANDBOX_RUNNER_EGRESS_IMAGE");
  const resolvers = list("SANDBOX_RUNNER_EGRESS_RESOLVERS");
  if ((online && resolvers.length === 0) || resolvers.length > 3
    || !resolvers.every((one) => one.endsWith(":53") && isIPv4(one.slice(0, -3)) && !notPublic.check(one.slice(0, -3), "ipv4"))) throw invalid("SANDBOX_RUNNER_EGRESS_RESOLVERS");
  const pool = value("SANDBOX_RUNNER_EGRESS_POOL") || "10.250.0.0/16";
  const prefix = cidr(pool)?.prefix ?? 0;
  if (prefix < 8 || prefix > 29) throw invalid("SANDBOX_RUNNER_EGRESS_POOL");
  const added = list("SANDBOX_RUNNER_EGRESS_PORTS").map(Number);
  const ports = [...new Set([443, ...added])].sort((a, b) => a - b);
  if (!added.every((port) => Number.isInteger(port) && port >= 1 && port <= 65_535 && !refusedPorts.has(port)) || ports.length > 8) throw invalid("SANDBOX_RUNNER_EGRESS_PORTS");
  const privateZones = list("SANDBOX_RUNNER_EGRESS_PRIVATE_ZONES");
  if (!privateZones.every((zone) => canonicalHost(zone) === zone)) throw invalid("SANDBOX_RUNNER_EGRESS_PRIVATE_ZONES");
  const deny = list("SANDBOX_RUNNER_EGRESS_DENY_CIDRS");
  const denyCidrs = deny.length === 1 && deny[0] === "none" ? [] : deny;
  if ((online && deny.length === 0) || !denyCidrs.every((one) => cidr(one) !== undefined)) throw invalid("SANDBOX_RUNNER_EGRESS_DENY_CIDRS");
  return {
    ceiling, image: image === "" ? undefined : image, resolvers, pool, ports, privateZones, denyCidrs,
    max: count("SANDBOX_RUNNER_EGRESS_MAX", 32, 256),
    outBytes: count("SANDBOX_RUNNER_EGRESS_MAX_OUT_MB", 25, 1024) * 1024 * 1024, inBytes: count("SANDBOX_RUNNER_EGRESS_MAX_IN_MB", 250, 10_240) * 1024 * 1024,
    leaseMinutes: count("SANDBOX_RUNNER_EGRESS_LEASE_MINUTES", 60, 1440),
  };
}

/** SHA-256 over the runner's live ceiling, ports, deny list, private zones, resolvers and pool (ADR 0081 section 9). */
export const runnerRevision = (s: EgressSettings): string => createHash("sha256")
  .update(JSON.stringify([s.ceiling, s.ports, s.denyCidrs, s.privateZones, s.resolvers, s.pool])).digest("hex");
const memberOptions: Readonly<Record<string, string>> = {
  "com.docker.network.bridge.gateway_mode_ipv4": "isolated", "com.docker.network.bridge.enable_icc": "true", "com.docker.network.bridge.enable_ip_masquerade": "false",
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
// The daemon returns a network's options and labels with their keys sorted.
const sameMap = (a: Record<string, string>, b: Record<string, string>) => same(Object.entries(a).sort(([x], [y]) => x.localeCompare(y)), Object.entries(b).sort(([x], [y]) => x.localeCompare(y)));
const isolation = () => new RunnerError("isolation-unavailable");
type Docker = DockerTransport & EgressTransport;
const ipAt = (base: number, offset: number) => [24, 16, 8, 0].map((shift) => ((base + offset) >>> shift) & 255).join(".");

/** A member's network as the runner made it: its id and name, its subnet, and the proxy's and member's addresses. */
export interface MemberNetwork { id: string; name: string; subnet: string; proxyIp: string; memberIp: string; labels: Record<string, string> }

export class EgressNetworks {
  readonly #docker: Docker;
  readonly #pool: { base: number; size: number };
  readonly #used = new Set<number>();
  readonly #owner: string;
  constructor(docker: Docker, pool: string, owner: string) {
    const parsed = cidr(pool);
    if (parsed === undefined || parsed.prefix > 29) throw isolation();
    const base = parsed.address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
    this.#docker = docker;
    this.#owner = owner;
    this.#pool = { base: base - (base % 2 ** (32 - parsed.prefix)), size: 2 ** (29 - parsed.prefix) };
  }

  /** Apply the same bridge requirements as sandbox-prepare.sh, including after a network was replaced. */
  async upstreamSubnet(): Promise<string> {
    const facts = await this.#docker.inspectNetwork(upstreamNetwork), subnet = facts?.subnets.find((one) => cidr(one) !== undefined);
    if (facts?.name !== upstreamNetwork || facts.driver !== "bridge" || facts.internal || facts.ipv6
      || subnet === undefined || facts.subnets.some((one) => one.includes(":"))) throw isolation();
    const bridge = "com.docker.network.bridge.";
    const nat = facts.options[bridge + "gateway_mode_ipv4"], masquerade = facts.options[bridge + "enable_ip_masquerade"];
    if (facts.options[bridge + "enable_icc"] !== "false" || (masquerade && masquerade !== "true") || (nat && nat !== "nat")) throw isolation();
    return subnet;
  }

  /** Creates and starts a pair's egress container on the upstream network, after assertHardenedOnline. */
  async startProxy(plan: EgressPlan): Promise<string> {
    const spec = egressSpec(plan);
    assertHardenedOnline(spec, { kind: "egress", plan });
    const id = await this.#docker.createContainer(`ac-egress-${plan.labels[egressLabel.pair]?.slice(0, 20) ?? ""}-${randomBytes(4).toString("hex")}`, spec);
    await this.#docker.startContainer(id);
    if ((await this.#docker.inspectContainer(id))?.running !== true) throw isolation();
    return id;
  }

  /** A new empty network for one member, then the proxy at its fixed address as the one endpoint (none for the doctor's scratch network). */
  async open(proxyId: string | undefined, labels: Record<string, string>): Promise<MemberNetwork> {
    const free = [...Array(Math.min(this.#pool.size, 8192)).keys()].filter((index) => !this.#used.has(index));
    const index = free[Math.floor(Math.random() * free.length)];
    if (index === undefined) throw new RunnerError("capacity");
    this.#used.add(index);
    const start = this.#pool.base + index * 8;
    const pair = labels[egressLabel.pair] ?? "", member = labels[egressLabel.member] ?? "";
    const made = { id: "", name: `ac-net-${pair.slice(0, 20)}-${member}`, subnet: `${ipAt(start, 0)}/29`, proxyIp: ipAt(start, 2), memberIp: ipAt(start, 3), labels };
    // A create the daemon refused (a 4xx) made nothing and frees its subnet. On any other failure the subnet stays taken:
    // a create the client gave up on may still finish, and only a removal that saw it frees it. The error passes through.
    made.id = await this.#docker.createNetwork({
      Name: made.name, Driver: "bridge", Internal: true, Attachable: false, EnableIPv6: false,
      IPAM: { Driver: "default", Config: [{ Subnet: made.subnet }] }, Options: { ...memberOptions }, Labels: labels,
    }).catch((error: unknown) => {
      if (/^4\d\d$/.test(String((error as { statusCode?: unknown } | null)?.statusCode))) this.#used.delete(index);
      throw error;
    });
    try {
      await this.admit(made, []);
    } catch (error) {
      // A standalone doctor has no background sweep. Clean up its own failed scratch creation here.
      if (proxyId === undefined) await this.remove(made);
      throw error;
    }
    if (proxyId === undefined) return made;
    await this.#docker.connectNetwork(made.id, proxyId, made.proxyIp);
    await this.admit(made, [{ id: proxyId, ipv4: made.proxyIp }]);
    return made;
  }

  /**
   * Refuses unless the network still has exactly the options it was made with, no gateway, its own labels and
   * exactly `members` (`extra`, when given, may also be present: a created member the daemon already lists).
   */
  async admit(network: MemberNetwork, members: { id: string; ipv4: string }[], extra?: { id: string; ipv4: string }): Promise<void> {
    const facts: NetworkFacts | undefined = await this.#docker.inspectNetwork(network.id);
    const found = (facts?.members ?? []).filter((one) => one.id !== extra?.id || one.ipv4 !== extra.ipv4);
    const sorted = (list: { id: string; ipv4: string }[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
    if (facts?.name !== network.name || !facts.internal || facts.attachable || facts.ipv6 || facts.gateways.length > 0
      || !sameMap(facts.options, memberOptions) || !sameMap(facts.labels, network.labels) || !same(facts.subnets, [network.subnet])
      || !same(sorted(found), sorted(members))) throw isolation();
  }

  /** Removes one network and confirms it is gone; its subnet is free again only then, and only if this call saw it. */
  async remove(network: { id: string; subnet?: string }): Promise<boolean> {
    const seen = await this.#docker.inspectNetwork(network.id).catch(() => undefined);
    // A foreign member is disconnected first: the daemon removes no network that still has an endpoint.
    for (const member of seen?.members ?? []) {
      await this.#docker.disconnectNetwork(network.id, member.id).catch(() => undefined);
    }
    await this.#docker.removeNetwork(network.id).catch(() => undefined);
    if (await this.#docker.inspectNetwork(network.id).catch(() => true) !== undefined) return false;
    const start = network.subnet === undefined ? undefined : cidr(network.subnet)?.address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
    if (start !== undefined && seen !== undefined) this.#used.delete((start - this.#pool.base) / 8);
    return true;
  }

  /**
   * Removes every egress object of this runner's owner that `label` selects, in the section 5 order (members, then
   * proxies, then networks), except what `keep` keeps, and says whether each removal was confirmed. `beforeProxies`
   * runs between the members and the proxies: the proxy's final byte read.
   */
  async teardown(label: string, keep?: (labels: Record<string, string>) => boolean, beforeProxies?: () => Promise<void>): Promise<boolean> {
    const mine = (one: { labels: Record<string, string> }) => one.labels[egressOwnerLabel] === this.#owner && keep?.(one.labels) !== true;
    const containers = (await this.#docker.listContainers(label)).filter(mine);
    const proxies = containers.filter((one) => one.labels[egressLabel.member] === "proxy");
    let confirmed = true;
    for (const one of [...containers.filter((box) => !proxies.includes(box)), undefined, ...proxies]) {
      if (one === undefined) await beforeProxies?.();
      else confirmed = await removeBox(this.#docker, one.id).then(() => true, () => false) && confirmed;
    }
    for (const network of (await this.#docker.listNetworks(label)).filter(mine)) {
      const subnet = (await this.#docker.inspectNetwork(network.id).catch(() => undefined))?.subnets[0];
      confirmed = await this.remove({ id: network.id, subnet }) && confirmed;
    }
    return confirmed;
  }

  /** Every egress object under the owner label, for the startup sweep and the second-runner check. */
  async listed(owner: string): Promise<{ id: string; labels: Record<string, string> }[]> {
    const label = `${egressOwnerLabel}=${owner}`;
    return [...await this.#docker.listContainers(label), ...await this.#docker.listNetworks(label)];
  }
}

/** Docker's plane for the shared lease core (egress-lease.ts): member networks, proxy containers and kernel byte counts. */
export function dockerEgressPlane(docker: Docker, pool: string, owner: string): EgressPlane<OnlinePlace, MemberNetwork> {
  const networks = new EgressNetworks(docker, pool, owner);
  return {
    probe: async (labels) => {
      const info = await docker.info().catch(() => undefined);
      const upstream = await networks.upstreamSubnet().catch(() => undefined);
      const scratch = upstream !== undefined && Number(info?.version.split(".")[0]) >= 28 ? await networks.open(undefined, labels).catch(() => undefined) : undefined;
      return { isolated: scratch !== undefined && await networks.remove(scratch), pools: info?.pools ?? [] };
    },
    upstreamSubnet: () => networks.upstreamSubnet(),
    startProxy: async ({ argument, image, owner: by, instance, limits, labels }) => ({
      id: await networks.startProxy({ image: image.ref, imageId: image.id, inheritedEnvKeys: image.inheritedEnvKeys, upstream: upstreamNetwork, argument: JSON.stringify(argument), owner: by, instance, limits, labels }),
    }),
    bytes: (proxy) => docker.upstreamBytes(proxy.id),
    join: async (proxy, labels) => {
      const network = await networks.open(proxy.id, labels);
      return { place: { network: network.name, proxyIp: network.proxyIp, memberIp: network.memberIp, labels: network.labels }, member: network };
    },
    admit: (network, proxy, box, created) => created
      ? networks.admit(network, [{ id: proxy.id, ipv4: network.proxyIp }], { id: box, ipv4: network.memberIp })
      : networks.admit(network, [{ id: proxy.id, ipv4: network.proxyIp }, { id: box, ipv4: network.memberIp }]),
    leave: (network) => networks.remove(network),
    teardown: (selector, keep, beforeProxies) => networks.teardown(selector, keep, beforeProxies),
    listed: (by) => networks.listed(by),
    input: (box) => docker.attachInput(box),
  };
}
