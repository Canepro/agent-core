import { afterEach, expect, it, vi } from "vitest";
import * as address from "./connections/address.ts";
import { refreshServiceAddresses, watchServiceAddresses } from "./service-addresses.ts";
import { discoverConnector } from "./connectors/discovery.ts";
import { addConnector, emptyRegistry } from "./connectors/registry.ts";

// Synthetic names only: the engine's resolver answers from this table, and nothing here opens a socket.
// A name in `hung` never answers; `asked` counts the look-ups each name was given.
const { dns, hung, asked } = vi.hoisted(() => ({ dns: new Map<string, string[]>(), hung: new Set<string>(), asked: new Map<string, number>() }));
vi.mock("node:dns/promises", () => ({
  lookup: (host: string) => {
    asked.set(host, (asked.get(host) ?? 0) + 1);
    if (hung.has(host)) return new Promise(() => undefined);
    const found = dns.get(host);
    return found === undefined ? Promise.reject(new Error("ENOTFOUND"))
      : Promise.resolve(found.map((ip) => ({ address: ip, family: ip.includes(":") ? 6 : 4 })));
  },
}));

/**
 * One operator discovery of a connector that opens 10.20.0.0/16, through the production caller: what the socket layer
 * was handed (its address rule) and whether it refused the endpoint before any dial. The wire is closed unused.
 */
async function discover(url: string) {
  let seen: { allowed: (ip: string) => boolean; refused: boolean } | undefined;
  const open = address.destinationDispatcher;
  const spy = vi.spyOn(address, "destinationDispatcher").mockImplementation((...args) => {
    let refused = false;
    try { void open(...args).close(); } catch (error) { refused = error instanceof Error && error.message === "address-refused"; }
    seen = { allowed: args[3], refused };
    throw new Error("stopped-before-dial");
  });
  const { connectors: [connector] } = addConnector(emptyRegistry, { name: "lan", url, auth: "none", privateRanges: ["10.20.0.0/16"] });
  await expect(discoverConnector(connector!, undefined, { timeoutMs: 2000 })).rejects.toThrow();
  spy.mockRestore();
  if (seen === undefined) throw new Error("no dispatch");
  return seen;
}

afterEach(() => { dns.clear(); vi.unstubAllEnvs(); });

it("refuses the database inside an opened private range by address and by name, and follows it when it moves", async () => {
  const log = vi.fn();
  dns.set("db.internal", ["10.20.0.7"]);
  await watchServiceAddresses({ AGENT_CORE_DATABASE_URL: "postgres://agent:synthetic@db.internal:5432/agent",
    AGENT_CORE_WEB_PROVIDER: "searxng", AGENT_CORE_WEB_ENDPOINT: "http://10.20.0.40:8080" }, log);
  const atDatabase = await discover("https://10.20.0.7/mcp");
  expect(atDatabase.refused).toBe(true);
  expect([atDatabase.allowed("10.20.0.7"), atDatabase.allowed("10.20.0.8")]).toEqual([false, true]);
  expect((await discover("https://db.internal/mcp")).refused).toBe(true);
  // The operator's SearXNG endpoint is a service too, given as a literal private address.
  expect((await discover("https://10.20.0.40/mcp")).refused).toBe(true);
  // A failover: the next fence resolves again and refuses the new address, without a restart.
  dns.set("db.internal", ["10.20.0.9"]);
  expect((await discover("https://10.20.0.9/mcp")).refused).toBe(true);
  expect(log).not.toHaveBeenCalled();
  // The database host as the driver (pg) reads it: from ?host= under an empty authority, from PGHOST under an empty
  // host, and from AGENT_CORE_DATABASE_HOST. `//...` is a socket path to pg, as is a ?host= path: neither names a host.
  vi.stubEnv("PGHOST", "10.20.5.7");
  for (const [env, at, refused] of [
    [{ AGENT_CORE_DATABASE_URL: "postgres://u:synthetic@/db?host=10.20.5.5" }, "10.20.5.5", true],
    [{ AGENT_CORE_DATABASE_URL: "//u:synthetic@10.20.5.6/db" }, "10.20.5.6", false],
    [{ AGENT_CORE_DATABASE_URL: "postgres:///db" }, "10.20.5.7", true],
    [{ AGENT_CORE_DATABASE_URL: "postgres://u:synthetic@/db?host=/var/run/postgresql" }, "10.20.5.7", false],
    [{ AGENT_CORE_DATABASE_HOST: "10.20.5.8" }, "10.20.5.8", true],
    // A value the driver cannot read either: unresolved, so every opened range stays closed.
    [{ AGENT_CORE_DATABASE_URL: "postgres://u:synthetic@[zz/db" }, "10.20.5.9", true],
  ] as const) {
    await watchServiceAddresses(env, log);
    expect.soft([env, (await discover(`https://${at}/mcp`)).refused]).toEqual([env, refused]);
  }
  expect.soft(log.mock.calls).toEqual([[{ event: "service-address-unresolved", setting: "AGENT_CORE_DATABASE_URL" }]]);
  // A resolver that stops answering: each refresh gives up after 2 s, and none starts a second look-up of that name.
  hung.add("slow.internal");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  for (const refresh of [() => watchServiceAddresses({ AGENT_CORE_DATABASE_HOST: "slow.internal" }, log), refreshServiceAddresses, refreshServiceAddresses]) {
    const done = refresh();
    await vi.advanceTimersByTimeAsync(2000);
    await done;
  }
  vi.useRealTimers();
  expect(asked.get("slow.internal")).toBe(1);
});

it("drops a public service address, and closes the opened ranges while a service name is unresolved", async () => {
  const log = vi.fn();
  dns.set("chat.example.com", ["93.184.216.34"]);
  dns.set("db-private.internal", ["10.20.0.11"]);
  dns.set("db-public.example.com", ["93.184.216.35"]);
  const env = { TOKEN_AGENT_RC_URL: "https://chat.example.com", TOKEN_AGENT_SANDBOX_URL: "http://runner.internal:8080",
    AGENT_CORE_DATABASE_URL: "postgres://agent:synthetic@db-private.internal,db-public.example.com:5432/agent" };
  await watchServiceAddresses(env, log);
  const closed = await discover("https://10.20.0.8/mcp");
  // The workspace's public address stays open to an unrelated connector behind the same edge.
  expect([closed.refused, closed.allowed("10.20.0.8"), closed.allowed("93.184.216.34")]).toEqual([true, false, true]);
  // Nor is a public host name refused at dial, even beside a private host in the same setting.
  expect((await discover("https://chat.example.com/mcp")).refused).toBe(false);
  expect((await discover("https://db-public.example.com/mcp")).refused).toBe(false);
  expect((await discover("https://db-private.internal/mcp")).refused).toBe(true);
  dns.set("runner.internal", ["10.30.0.2"]);
  const open = await discover("https://10.20.0.8/mcp");
  expect([open.refused, open.allowed("10.20.0.8")]).toEqual([false, true]);
  const lines = log.mock.calls.map(([line]) => line as unknown);
  expect(lines.slice(0, 3)).toEqual(expect.arrayContaining([
    { event: "service-address-public", setting: "TOKEN_AGENT_RC_URL" },
    { event: "service-address-public", setting: "AGENT_CORE_DATABASE_URL" },
    { event: "service-address-unresolved", setting: "TOKEN_AGENT_SANDBOX_URL" },
  ]));
  expect(lines.slice(3)).toEqual([{ event: "service-address-resolved", setting: "TOKEN_AGENT_SANDBOX_URL" }]);
});
