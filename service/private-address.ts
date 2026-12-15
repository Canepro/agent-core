import { isIP, BlockList } from "node:net";

const privateNetworks = new BlockList();
for (const [address, prefix] of [
  ["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16],
] as const) privateNetworks.addSubnet(address, prefix, "ipv4");
privateNetworks.addAddress("::1", "ipv6");
privateNetworks.addSubnet("fc00::", 7, "ipv6");
privateNetworks.addSubnet("fe80::", 10, "ipv6");

/** AWS's instance metadata address over IPv6, inside the unique-local range: refused by connectors and the offline profile. */
export const cloudMetadataV6 = "fd00:ec2::254";

export function privateAddress(value: string, setting: string): string {
  const family = isIP(value);
  if (!family || value.includes("%") || (family === 6 && new URL(`http://[${value}]/`).hostname.startsWith("[::ffff:")) ||
      !privateNetworks.check(value, family === 6 ? "ipv6" : "ipv4")) throw new Error("invalid-" + setting);
  return family === 6 ? new URL(`http://[${value}]/`).hostname.slice(1, -1) : value;
}
