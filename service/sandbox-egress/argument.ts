import { BlockList, isIPv4 } from "node:net";
import { canonicalEntry, maxAgentHosts, refusedPorts } from "../workspace/egress-policy.ts";

// ADR 0081 sections 3, 4 and 8: the one argument the runner passes each egress gate, as JSON of at most 8 KiB.
// The runner builds it; the gate (main.ts) refuses to start on anything this parser does not accept.

export interface GateArgument {
  mode: "allow-list" | "full";
  /** Canonical entries (egress-policy.ts), sorted and only under `allow-list`. */
  hosts: string[];
  /** The ports a box may ask for, from the runner's checked setting. */
  ports: number[];
  /** One to three `ipv4:53` resolvers the runner already checked are public. */
  resolvers: string[];
  /** IPv4 CIDRs the runner adds to Smokescreen's deny ranges: its pool, the daemon's pools, the operator's list. */
  denyCidrs: string[];
  /** Operator suffixes refused before DNS, lowercase ASCII. */
  privateZones: string[];
  /** The upstream network's IPv4 CIDR: denied to Smokescreen, and a connection arriving there is dropped. */
  upstreamSubnet: string;
  /** What remains of the conversation's rolling allowance when this gate starts. */
  allowance: { outBytes: number; inBytes: number };
  tunnels: number;
  attemptsPerMinute: number;
  idleSeconds: number;
  /** Kubernetes only: the port and 32-byte hex key of the signed byte-count answer (gate.ts createStats). */
  stats?: { port: number; key: string } | undefined;
}

export const maxArgumentBytes = 8192;
const defaults = { tunnels: 16, attemptsPerMinute: 60, idleSeconds: 120 } as const;

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown, low: number, high: number): value is number => Number.isSafeInteger(value) && (value as number) >= low && (value as number) <= high;
const texts = (value: unknown, high: number): value is string[] => Array.isArray(value) && value.length <= high && value.every((one: unknown) => typeof one === "string");
const portList = (value: unknown): value is number[] => Array.isArray(value) && value.length > 0 && value.length <= 16
  && value.every((one: unknown) => count(one, 1, 65535) && !refusedPorts.has(one));
const zone = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** An IPv4 CIDR as `address/prefix`, or undefined. */
export function cidr(text: string): { address: string; prefix: number } | undefined {
  const [address = "", prefix = "", extra] = text.split("/");
  return extra === undefined && isIPv4(address) && /^\d{1,2}$/.test(prefix) && Number(prefix) <= 32 ? { address, prefix: Number(prefix) } : undefined;
}

/** A BlockList holding one IPv4 CIDR. */
export function subnet(text: string): BlockList {
  const list = new BlockList();
  const parsed = cidr(text);
  if (parsed) list.addSubnet(parsed.address, parsed.prefix, "ipv4");
  return list;
}

/** The gate's argument, or undefined when any field is missing, unknown or out of range. */
export function parseGateArgument(text: string): GateArgument | undefined {
  if (Buffer.byteLength(text) > maxArgumentBytes) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!record(value)) return undefined;
  const { mode, hosts, ports, resolvers, denyCidrs, privateZones, upstreamSubnet, allowance, ...rest } = value;
  const { tunnels = defaults.tunnels, attemptsPerMinute = defaults.attemptsPerMinute, idleSeconds = defaults.idleSeconds, stats, ...unknown } = rest;
  if (Object.keys(unknown).length > 0 || (mode !== "allow-list" && mode !== "full")) return undefined;
  if (!texts(hosts, maxAgentHosts) || !hosts.every((one) => canonicalEntry(one) === one) || (mode === "allow-list") !== (hosts.length > 0)) return undefined;
  if (!portList(ports)) return undefined;
  if (!texts(resolvers, 3) || resolvers.length === 0 || !resolvers.every((one) => one.endsWith(":53") && isIPv4(one.slice(0, -3)))) return undefined;
  if (!texts(denyCidrs, 256) || !denyCidrs.every((one) => cidr(one) !== undefined)) return undefined;
  if (!texts(privateZones, 64) || !privateZones.every((one) => zone.test(one))) return undefined;
  if (typeof upstreamSubnet !== "string" || cidr(upstreamSubnet) === undefined || !record(allowance)) return undefined;
  const { outBytes, inBytes, ...extra } = allowance;
  if (Object.keys(extra).length > 0 || !count(outBytes, 0, Number.MAX_SAFE_INTEGER) || !count(inBytes, 0, Number.MAX_SAFE_INTEGER)) return undefined;
  if (!count(tunnels, 1, 1024) || !count(attemptsPerMinute, 1, 10_000) || !count(idleSeconds, 1, 86_400)) return undefined;
  const { port, key, ...statsExtra } = record(stats) ? stats : { port: undefined, key: undefined };
  if (stats !== undefined && (!record(stats) || Object.keys(statsExtra).length > 0 || !count(port, 1024, 65535) || port === 3128 || typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key))) return undefined;
  return {
    mode, hosts, ports, resolvers, denyCidrs, privateZones, upstreamSubnet,
    allowance: { outBytes, inBytes }, tunnels, attemptsPerMinute, idleSeconds, ...(stats === undefined ? {} : { stats: { port: port as number, key: key as string } }),
  };
}
