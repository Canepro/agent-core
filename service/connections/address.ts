import { isIP, BlockList, type LookupFunction } from "node:net";
import { lookup } from "node:dns";
import { networkInterfaces } from "node:os";
import { buildConnector, Client } from "undici";
import { isConnectionSender } from "./client.ts";
import { bindWire, DialRefusal } from "./fetch.ts";
import { offline } from "../offline.ts";
import { cloudMetadataV6 } from "../private-address.ts";
import { nameOf, serviceFence } from "../service-addresses.ts";

/** One CIDR as written: an address with no zone, then a whole prefix length in range for its family; else undefined. */
function cidr(entry: string): { ip: string; bits: number; family: 4 | 6 } | undefined {
  const [ip, bits, extra] = entry.split("/");
  const family = isIP(ip ?? "");
  const max = family === 4 ? 32 : 128;
  if (!ip || (family !== 4 && family !== 6) || extra !== undefined || bits === undefined || !/^(0|[1-9]\d{0,2})$/.test(bits) || Number(bits) > max || ip.includes("%"))
    return undefined;
  return { ip, bits: Number(bits), family };
}

function subnets(entries: string[]) {
  const list = new BlockList();
  for (const entry of entries) {
    const range = cidr(entry);
    if (!range) throw new Error("invalid-address-range");
    list.addSubnet(range.ip, range.bits, range.family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

const reserved = subnets([
  "0.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "192.0.0.0/24", "192.0.2.0/24",
  "192.31.196.0/24", "192.52.193.0/24", "192.88.99.0/24", "192.175.48.0/24", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", "168.63.129.16/32",
  "2001::/23", "2001:20::/28", "2001:db8::/32", "2002::/16", "2620:4f:8000::/48", "3fff::/20", `${cloudMetadataV6}/128`,
]);
/** RFC 1918 and the IPv6 unique-local range, each on its own so a range is checked against the one it falls in. */
const privateBases = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"].map((base) => {
  const range = cidr(base);
  if (!range) throw new Error("invalid-address-range");
  return { ...range, list: subnets([base]) };
});
const privateNetworks = subnets(privateBases.map(({ ip, bits }) => `${ip}/${String(bits)}`));
/**
 * Whether `range` is a well-formed CIDR inside RFC 1918 or the IPv6 unique-local range, never wider than the base it
 * falls in: the only ranges a connector's `privateRanges` may open (ADR 0072 P2).
 */
export function isPrivateRange(range: string): boolean {
  const parsed = cidr(range);
  return parsed !== undefined && privateBases.some((base) => base.family === parsed.family && parsed.bits >= base.bits &&
    base.list.check(parsed.ip, parsed.family === 4 ? "ipv4" : "ipv6"));
}
const globalV6 = subnets(["2000::/3"]);
/**
 * Which resolved addresses an attempt may dial. `privateRanges` opens only private (RFC 1918 or ULA) addresses inside
 * them; reserved, loopback, link-local and metadata ranges, the engine's own interfaces and its services' private
 * addresses (../service-addresses.ts) stay refused whatever it says, and while a service name is unresolved it opens
 * nothing. `privateOnly` (a plain `http:` endpoint, ADR 0072 P2) admits nothing outside `privateRanges` at all, and nor
 * does any attempt while the offline profile is on (offline.ts), whatever the endpoint's scheme.
 */
export function addressPolicy(privateRanges: string[], denyRanges: string[], privateOnly = false) {
  const onlyPrivate = privateOnly || offline();
  const operatorDeny = subnets(denyRanges);
  const own = Object.values(networkInterfaces()).flatMap(entries => entries?.map(item => item.address) ?? []);
  const services = serviceFence();
  for (const ip of [...own, ...services.addresses]) {
    if (!isIP(ip)) throw new Error("invalid-service-address");
    operatorDeny.addAddress(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
  }
  const allowedPrivate = subnets(services.unresolved ? [] : privateRanges);
  return (ip: string) => {
    const family = isIP(ip);
    const kind = family === 4 ? "ipv4" : "ipv6";
    if (!family || ip.includes("%") || reserved.check(ip, kind) || operatorDeny.check(ip, kind)) return false;
    if (family === 6 && !globalV6.check(ip, kind)) {
      // Treat mapped/translated addresses as their own refused class. BlockList
      // otherwise also matches IPv4 ranges against mapped IPv6.
      if (!/^(?:fc|fd)/i.test(ip)) return false;
    }
    if (onlyPrivate) return privateNetworks.check(ip, kind) && allowedPrivate.check(ip, kind);
    return !privateNetworks.check(ip, kind) || allowedPrivate.check(ip, kind);
  };
}

/** The socket consumes these same answers. A mixed answer refuses the dial. */
export function destinationDispatcher(token: unknown, attemptId: string, endpoint: string, allowed: (ip: string) => boolean,
  signal: AbortSignal, requestCheck: () => () => void, ca?: string) {
  if (!isConnectionSender(token)) throw new Error("operation-refused");
  const url = new URL(endpoint);
  return openAttempt(token, attemptId, url, allowed, signal, requestCheck, ca);
}

function openAttempt(token: unknown, attemptId: string, url: URL, allowed: (ip: string) => boolean,
  signal: AbortSignal, requestCheck: () => () => void, ca?: string) {
  const { client, close } = fencedClient(url, allowed, signal, requestCheck, ca);
  return bindWire(token, client, attemptId, url.href, close);
}

/**
 * One origin's HTTP/1.1 client whose every dial keeps the fence's socket rules: the request's own host and scheme,
 * every resolved address `allowed`, the dialled socket pinned to the checked answer, at most 3 dials, TLS verified,
 * and `requestCheck` passed before and after each lookup. A connector attempt binds it to its frames (openAttempt);
 * the OAuth wire (auth-fetch.ts) sends its few pinned requests through it. Closed on `signal`.
 */
export function fencedClient(url: URL, allowed: (ip: string) => boolean, signal: AbortSignal, requestCheck: () => () => void, ca?: string) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  signal.throwIfAborted();
  // A service's own name is refused whatever it resolves to now, so an address the fence has not caught up with
  // cannot open it.
  if ((isIP(host) && !allowed(host)) || serviceFence().names.includes(nameOf(host))) throw new Error("address-refused");
  let dials = 0;
  const connect: buildConnector.connector = (options, callback) => {
    if (signal.aborted || options.hostname !== host || options.protocol !== url.protocol || (url.protocol !== "https:" && url.protocol !== "http:")) {
      callback(new Error("address-refused"), null);
      return;
    }
    // Latch the initiating frame. A delayed resolver callback cannot use
    // the grant of a later frame that now owns this attempt.
    let current: () => void;
    try { current = requestCheck(); current(); } catch { callback(new DialRefusal("grant-revoked"), null); return; }
    if (++dials > 3) { callback(new DialRefusal("dial-limit"), null); return; }
    const checked = new BlockList();
    if (isIP(host)) checked.addAddress(host, isIP(host) === 4 ? "ipv4" : "ipv6");
    let dialFailure = "connection-failed";
    const checkedLookup: LookupFunction = (name, query, done) => {
      try { current(); } catch { dialFailure = "grant-revoked"; done(new Error(dialFailure), "", 0); return; }
      lookup(name, { all: true, order: "verbatim" }, (err, answers) => {
        // The resolver may have been waiting while the grant was revoked.
        try { current(); } catch { dialFailure = "grant-revoked"; done(new Error(dialFailure), "", 0); return; }
        if (err || signal.aborted || name !== host || !answers.length || answers.some(a => !allowed(a.address))) {
          dialFailure = "address-refused";
          done(new Error("address-refused"), "", 0);
          return;
        }
        const matching = answers.filter(a => !query.family || a.family === query.family ||
          (query.family === "IPv4" && a.family === 4) || (query.family === "IPv6" && a.family === 6));

        const first = matching[0];
        if (!first) done(new Error("address-refused"), "", 0);
        else {
          checked.addAddress(first.address, first.family === 4 ? "ipv4" : "ipv6");
          if (query.all) done(null, [first]);
          else done(null, first.address, first.family);
        }
      });
    };
    const dial = buildConnector({ ca, autoSelectFamily: false, lookup: checkedLookup, allowH2: false, rejectUnauthorized: true, signal });
    dial(options, (error, socket) => {
      if (error) { callback(new DialRefusal(dialFailure), null); return; }
      try { current(); } catch {
        socket.destroy();
        callback(new DialRefusal("grant-revoked"), null);
        return;
      }
      const ip = socket.remoteAddress;
      if (signal.aborted || !ip || !allowed(ip) || !checked.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6")) {
        socket.destroy();
        callback(new Error("address-refused"), null);
      } else callback(null, socket);
    });
  };
  const client = new Client(url.origin, {
    allowH2: false, pipelining: 1, connect,
    // Inbound response size is enforced per-frame in `service/connections/fetch.ts` (256 KiB default, 1 MiB ceiling)
    // so oversize replies produce a typed `FrameTooLargeError` carrying `capBytes` and `receivedBytes`.
    maxResponseSize: -1, headersTimeout: 5000, bodyTimeout: 5000,
  });
  // The fence owner aborts this generation on reload, including idle sockets.
  const stop = () => { void close(); };
  async function close() {
    signal.removeEventListener("abort", stop);
    await client.destroy();
  }
  signal.addEventListener("abort", stop, { once: true });
  return { client, close };
}
