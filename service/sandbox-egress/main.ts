import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseGateArgument } from "./argument.ts";
import { createGate, createStats } from "./gate.ts";

// ADR 0081 section 3: the egress container's entry point. One argument in, Smokescreen on loopback, the gate on 3128.
// It prints nothing on any path: a fault (a full or read-only tmpfs, a taken port) is exit 1, and the runner then
// finds the proxy gone.

const smokescreenPort = 4750;
// Ranges denied on top of Smokescreen's own and the runner's: this network, IETF protocol assignments, the three
// documentation ranges, benchmarking and the reserved 240/4.
const reserved = ["0.0.0.0/8", "192.0.0.0/24", "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "240.0.0.0/4"];

process.on("uncaughtException", () => process.exit(1));
const argument = parseGateArgument(process.argv[2] ?? "");
if (argument === undefined) process.exit(2);
process.on("SIGTERM", () => process.exit(0));

// JSON is YAML, so Smokescreen reads both files with no YAML writer here. They live in the container's tmpfs.
const dir = mkdtempSync(join(tmpdir(), "egress-"));
const acl = join(dir, "acl.yaml");
const config = join(dir, "config.yaml");
writeFileSync(acl, JSON.stringify({
  version: "v1", services: [],
  default: { name: "default", project: "agent-core", action: argument.mode === "full" ? "open" : "enforce", allowed_domains: argument.hosts },
}));
writeFileSync(config, JSON.stringify({
  network: "ip4", allow_missing_role: true, resolver_addresses: argument.resolvers, connect_timeout: "10s", acl_file: acl,
  deny_ranges: [...reserved, ...argument.denyCidrs, argument.upstreamSubnet], allow_self_connections: false, unsafe_allow_private_ranges: false,
}));

const smokescreen = spawn("/smokescreen", ["--config-file", config, "--listen-ip", "127.0.0.1", "--listen-port", String(smokescreenPort)], { stdio: "ignore" });
smokescreen.on("exit", () => process.exit(1)).on("error", () => process.exit(1));

const listening = () => new Promise<boolean>((resolve) => {
  const probe = connect(smokescreenPort, "127.0.0.1");
  probe.once("connect", () => { probe.destroy(); resolve(true); }).once("error", () => { resolve(false); });
});
let ready = false;
for (let tries = 0; tries < 100 && !ready; tries += 1) {
  ready = await listening();
  if (!ready) await sleep(100);
}
if (!ready) process.exit(1);
const gate = createGate(argument, smokescreenPort);
gate.on("error", () => process.exit(1)).listen(3128, "0.0.0.0");
// Kubernetes only: the signed byte counts the runner reads before it deletes this gate (ADR 0081 section 11 amendment).
if (argument.stats !== undefined) createStats(argument.stats.key, () => gate.bytes()).on("error", () => process.exit(1)).listen(argument.stats.port, "0.0.0.0");
