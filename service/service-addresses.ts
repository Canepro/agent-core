import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import ConnectionParameters from "pg/lib/connection-parameters";
import { serviceSettings } from "./offline.ts";

// The engine's own services, kept out of every range an operator opens to connectors (connections/address.ts
// addressPolicy): the services offline.ts names, Postgres (its URL or host, as the driver reads it), the SearXNG endpoint while it is the web
// search provider, and the admin listener's bind. This is not every address the engine calls: model routes are fenced
// by the model-choice destination fence, not by this list. Resolved again each time a fence is built for an attempt, so
// a service that moved (a failover, a rescheduled pod) is refused at its new address on the next dial without a
// restart; its host name is refused at dial too (fencedClient), unless every answer for that host was public.
const urlSettings = [...serviceSettings, "AGENT_CORE_WEB_ENDPOINT"];
const databaseSettings = ["AGENT_CORE_DATABASE_URL", "AGENT_CORE_DATABASE_HOST"];

/**
 * Addresses no one outside the operator's network reaches: RFC 1918, unique-local and shared (CGNAT) space, the ranges
 * a connector may open, plus loopback and link-local. A public answer is dropped, since it is open to everyone anyway
 * and denying it would refuse every connector behind the same CDN or load balancer as the workspace.
 */
const notGlobal = new BlockList();
for (const [ip, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16]] as const)
  notGlobal.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["fc00::", 7], ["fe80::", 10], ["::1", 128]] as const) notGlobal.addSubnet(ip, bits, "ipv6");
const kept = (ip: string) => notGlobal.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");

/** A host as the fence compares it: no brackets, lower case, no trailing dot. */
export const nameOf = (host: string) => host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");

/** Host names to look up; a socket path is local. Postgres may list several hosts in one. */
const hostNames = (hosts: string) => hosts.split(",").map(nameOf).filter((host) => host !== "" && !host.startsWith("/"));

/**
 * A setting's hosts, or undefined when a value is set that cannot be read: that counts as unresolved, so it never leaves
 * the list. The database is read by the driver's own code (pg's ConnectionParameters, through pg-connection-string's
 * parse): its URL forms, `?host=`, a socket path, and PGHOST under an empty host, exactly as the pool will connect.
 */
function hostsOf(setting: string, value: string): string[] | undefined {
  if (setting === "TOKEN_AGENT_ADMIN_HOST") return hostNames(value);
  if (databaseSettings.includes(setting)) {
    try {
      return hostNames(new ConnectionParameters(setting === "AGENT_CORE_DATABASE_URL" ? value : { host: value }).host ?? "");
    } catch {
      return undefined;
    }
  }
  if (value.startsWith("unix:")) return [];
  return URL.canParse(value) ? hostNames(new URL(value).hostname) : undefined;
}

interface Entry { readonly names: readonly string[]; readonly addresses: readonly string[]; readonly unresolved: boolean }
const entries = new Map<string, Entry>();
const loggedPublic = new Set<string>();
let source: { env: Readonly<Record<string, string | undefined>>; log: (line: Record<string, unknown>) => void } | undefined;
let inFlight: Promise<void> | undefined;
let timer: NodeJS.Timeout | undefined;
const pending = new Map<string, Promise<string[]>>();

/** What the fence refuses now: the kept addresses, the names that hold them, and whether any name is unresolved. */
export function serviceFence(): { readonly addresses: readonly string[]; readonly names: readonly string[]; readonly unresolved: boolean } {
  const all = [...entries.values()];
  return { addresses: [...new Set(all.flatMap((e) => e.addresses))], names: [...new Set(all.flatMap((e) => e.names))], unresolved: all.some((e) => e.unresolved) };
}

/**
 * One name's A and AAAA answers; refused after 2 s, so a resolver that stops answering cannot hold an attempt. A name
 * has at most one look-up running: a refresh while it runs waits on it again rather than starting another, so a slow
 * resolver cannot pile look-ups into libuv's small thread pool. The admin provider fence (admin/destination.ts) looks up
 * through it too, under the same limit.
 */
export function answersOf(host: string): Promise<string[]> {
  if (isIP(host) !== 0) return Promise.resolve([host]);
  let ask = pending.get(host);
  if (ask === undefined) {
    const started = lookup(host, { all: true }).then((found) => found.map((one) => one.address));
    const settle = () => { if (pending.get(host) === started) pending.delete(host); };
    void started.then(settle, settle);
    ask = started;
    pending.set(host, ask);
  }
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    ask,
    new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new Error("lookup-timeout")); }, 2000); }),
  ]).finally(() => { clearTimeout(timer); });
}

async function resolveAll(): Promise<void> {
  if (source === undefined) return;
  const { env, log } = source;
  await Promise.all([...urlSettings, ...databaseSettings, "TOKEN_AGENT_ADMIN_HOST"].map(async (setting) => {
    // SearXNG's endpoint is a service only while it is the provider (config.ts webSettings).
    const active = setting !== "AGENT_CORE_WEB_ENDPOINT" || env["AGENT_CORE_WEB_PROVIDER"]?.trim() === "searxng";
    const value = active ? env[setting]?.trim() ?? "" : "";
    const hosts = value === "" ? [] : hostsOf(setting, value);
    // Only an unset setting, or one that names only a socket, leaves the list.
    if (hosts?.length === 0) { entries.delete(setting); return; }
    const before = entries.get(setting);
    // Each host on its own: a name is refused at dial only when it kept a non-public answer or did not resolve, so a
    // public host listed beside a private one stays reachable.
    const results = await Promise.all((hosts ?? []).map((host) => answersOf(host).then((answers) => ({ host, answers: answers.filter((ip) => !ip.includes("%")) }),
      () => ({ host, answers: undefined }))));
    if (results.some((r) => r.answers?.some((ip) => !kept(ip)) === true) && !loggedPublic.has(setting)) {
      loggedPublic.add(setting);
      log({ event: "service-address-public", setting });
    }
    const unresolved = hosts === undefined || results.some((r) => r.answers === undefined);
    const addresses = results.flatMap((r) => r.answers?.filter(kept) ?? []);
    const names = results.filter((r) => isIP(r.host) === 0 && (r.answers === undefined || r.answers.some(kept))).map((r) => r.host);
    // Unresolved: its last addresses and names stay refused too, and every operator-opened range is closed until it
    // resolves (connections/address.ts addressPolicy), so a name the engine cannot place never leaves its service open.
    entries.set(setting, unresolved
      ? { names: [...new Set([...(before?.names ?? []), ...names])], addresses: [...new Set([...(before?.addresses ?? []), ...addresses])], unresolved }
      : { names, addresses, unresolved });
    if (unresolved && before?.unresolved !== true) log({ event: "service-address-unresolved", setting });
    if (!unresolved && before?.unresolved === true) log({ event: "service-address-resolved", setting });
  }));
}

/** Resolves the service settings again, once for every caller waiting at the same moment; never throws. */
export function refreshServiceAddresses(): Promise<void> {
  inFlight ??= resolveAll().finally(() => { inFlight = undefined; });
  return inFlight;
}

/**
 * Names the settings to read and where their fixed log lines go, resolves them once, and again every minute, so a
 * name that stops or starts resolving is logged even while no connector is called. The engine and the operator's
 * connector command call it at start, before any connector call; a host that does not resolve never stops the start.
 */
export function watchServiceAddresses(env: Readonly<Record<string, string | undefined>>, log: (line: Record<string, unknown>) => void): Promise<void> {
  source = { env, log };
  timer ??= setInterval(() => { void refreshServiceAddresses(); }, 60_000).unref();
  return refreshServiceAddresses();
}
