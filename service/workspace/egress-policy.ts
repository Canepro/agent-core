import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";

// ADR 0081's one shared definition of an agent's internet, loaded by the engine, the runner and the egress gate alike.

export const internetModes = ["none", "allow-list", "full"] as const;
export type InternetMode = (typeof internetModes)[number];
/** Whether `mode` reaches further than `ceiling`. */
export const aboveCeiling = (mode: InternetMode, ceiling: InternetMode): boolean => internetModes.indexOf(mode) > internetModes.indexOf(ceiling);

/** The most hosts one agent's list or the operator's host ceiling may hold. */
export const maxAgentHosts = 100;
export const maxCeilingHosts = 1000;
/** A box reaches TLS on 443 by default; plain HTTP is refused in every mode. */
export const egressPorts: readonly number[] = [443];
/** Ports no setting may ever open, so a box never sends mail or opens a remote shell from the host's address. */
export const refusedPorts: ReadonlySet<number> = new Set([22, 23, 25, 465, 587, 2525, 3389]);

// Top labels that only ever name something local, internal or reserved (RFC 6761, RFC 7686): `localhost`, mDNS,
// `.internal` (cloud metadata among them), reverse-lookup zones, and the special-use names.
const reservedTops = new Set(["localhost", "local", "internal", "arpa", "test", "invalid", "example", "onion"]);
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// The WHATWG host parser reads a name whose last label is a number (decimal or 0x hex) as an IPv4 address.
const numericTop = /^(?:[0-9]+|0x[0-9a-f]*)$/;

/**
 * A host name in its one canonical ASCII form, or undefined when it is not a public DNS name: Unicode or Punycode in,
 * WHATWG (UTS 46) ASCII out, lowercase, one trailing dot dropped. A scheme, path, port, user, IP literal, CIDR,
 * single label or reserved name is refused. `*.` is not accepted here (canonicalEntry).
 */
export function canonicalHost(input: string): string | undefined {
  if (input.length === 0 || input.length > 1024 || /[\s/\\:@?#[\]%*]/.test(input)) return undefined;
  let ascii = domainToASCII(input).toLowerCase();
  if (ascii.endsWith(".")) ascii = ascii.slice(0, -1);
  if (ascii.length === 0 || ascii.length > 253) return undefined;
  const labels = ascii.split(".");
  const top = labels.at(-1) ?? "";
  if (labels.length < 2 || !labels.every((one) => label.test(one)) || numericTop.test(top) || reservedTops.has(top)) return undefined;
  return ascii;
}

/** One list entry in canonical form: an exact host, or `*.` and a host of at least two labels; undefined when invalid. */
export function canonicalEntry(input: string): string | undefined {
  if (!input.startsWith("*.")) return canonicalHost(input);
  const rest = canonicalHost(input.slice(2));
  return rest === undefined ? undefined : `*.${rest}`;
}

/** Whether a canonical host is on a canonical list: an exact entry matches itself, a wildcard any deeper name, never its apex. */
export function hostListed(host: string, list: readonly string[]): boolean {
  return list.some((entry) => entry.startsWith("*.") ? host.endsWith(entry.slice(1)) : host === entry);
}

/** An agent's internet fields as its record holds them (token-agent/model.ts approvalPolicy); absent means the default. */
export interface InternetPolicy {
  internet?: InternetMode | undefined;
  allowList?: readonly string[] | undefined;
  fullInternetCommandApproval?: "once" | "conversation" | undefined;
  networkedCommandFiles?: "staged" | "conversation" | undefined;
}

/**
 * Why an agent's internet cannot run under the engine's ceiling, as a fixed code, or undefined. A ceiling of `none`
 * offers no internet. With no public-suffix list in the engine, an agent's wildcard needs the same wildcard in the
 * operator's host ceiling, and with a host ceiling set every exact host must fall inside it. Under `full` the host
 * ceiling bounds nothing.
 */
export function internetRefusal(
  policy: InternetPolicy, ceiling: { mode: InternetMode; hosts?: readonly string[] | undefined } | undefined,
): string | undefined {
  const mode = policy.internet ?? "none";
  if (mode === "none") return undefined;
  if (ceiling === undefined || ceiling.mode === "none") return "internet-not-available";
  if (aboveCeiling(mode, ceiling.mode)) return "internet-above-ceiling";
  if (mode === "full") return undefined;
  const list = policy.allowList ?? [];
  if (list.length === 0) return "internet-allow-list-empty";
  const outside = list.some((entry) => entry.startsWith("*.") ? ceiling.hosts?.includes(entry) !== true : ceiling.hosts !== undefined && !hostListed(entry, ceiling.hosts));
  return outside ? "internet-host-outside-ceiling" : undefined;
}

/**
 * The canonical policy object (ADR 0081 section 9). `files` and `commandLine` are the agent's Files and command
 * switches; `runnerRevision` is copied unchanged from the runner's signed doctor answer.
 */
export interface PolicyObject {
  mode: "allow-list" | "full";
  hosts: string[];
  ports: number[];
  networkedCommandFiles: "staged" | "conversation";
  fullInternetCommandApproval: "once" | "conversation";
  files: boolean;
  commandLine: boolean;
  runnerRevision: string;
  engineRevision: string;
}

/** What an online request carries (sandbox-runner/protocol.ts `egress`): the object and its digest. */
export interface EgressPolicy { policy: PolicyObject; policyDigest: string }

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
// JSON with object keys sorted at every depth, so a field nested later is hashed too.
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(",")}}`;
};

/** SHA-256 of the object's canonical JSON: the policy fingerprint both sides compute. */
export const policyDigest = (policy: PolicyObject): string => sha256(canonicalJson(policy));

/** Whether a policy has its one canonical shape: hosts and ports strictly ascending, hosts listed only under `allow-list`. */
export const policyCanonical = ({ mode, hosts, ports }: PolicyObject): boolean =>
  hosts.every((one, index) => index === 0 || (hosts[index - 1] ?? "") < one) && ports.every((one, index) => index === 0 || (ports[index - 1] ?? 0) < one)
  && (mode === "allow-list" ? hosts.length > 0 : hosts.length === 0);

/** One agent's policy now, or undefined at `none`, when a request carries no `egress` field at all. */
export function egressPolicy(
  agent: InternetPolicy & { files: boolean; commandLine: boolean }, revisions: { runnerRevision: string; engineRevision: string },
): EgressPolicy | undefined {
  const mode = agent.internet ?? "none";
  if (mode === "none") return undefined;
  const policy: PolicyObject = {
    mode,
    hosts: mode === "allow-list" ? [...new Set(agent.allowList ?? [])].sort() : [],
    ports: [...new Set(egressPorts)].sort((a, b) => a - b),
    networkedCommandFiles: agent.networkedCommandFiles ?? "staged",
    fullInternetCommandApproval: agent.fullInternetCommandApproval ?? "once",
    files: agent.files,
    commandLine: agent.commandLine,
    ...revisions,
  };
  return { policy, policyDigest: policyDigest(policy) };
}

/** The engine ceiling and the host ceiling file's sorted entries (null with no file), hashed. */
export function engineRevision(mode: InternetMode, hosts: readonly string[] | undefined): string {
  return sha256(JSON.stringify({ mode, hosts: hosts === undefined ? null : [...hosts].sort() }));
}
