#!/bin/sh
# The probe box's script, baked read-only at /usr/local/lib/agent-core/probe.sh by box.Dockerfile. The runner's
# probe box runs it as the box's user, through the same wrapper as a user command, to measure what the box really
# got. It judges nothing: it prints one JSON line of facts and exits 0, and the runner compares each fact with its own
# settings and refuses to start on any difference. The line goes to /dev/termination-log when that file is writable
# (Kubernetes reads it back from the Pod's status), else to stdout.
#
# Arguments, each optional and skipped when empty or malformed, so a probe of them reports "skipped" rather than
# reaching anywhere else: $1 a DNS server's IPv4 address, $2 the API server's IPv4
# address with an optional :port (443 when absent), $3 an off-cluster
# IPv4:port. Every one of those reaches must fail from inside a box.
#
# The facts: uid, gid, hostname, the sorted environment keys, the hard core, nofile and fsize limits (fsize in
# 512-byte blocks, as dash reports it), the first line of /proc/version, the Seccomp and NoNewPrivs fields of the
# box's own status, and for each target "open", "closed" (TCP) or "answer", "none" (UDP DNS), or "skipped".
set -u
# dash sets and exports PWD itself, over any value the runtime gave, so it is the shell's and not the box's.
unset PWD OLDPWD
# shellcheck disable=SC3045 # the box image's /bin/sh is dash, which takes ulimit -H
{ core=$(ulimit -H -c); nofile=$(ulimit -H -n); fsize=$(ulimit -H -f); }
exec node -e '
const fs = require("node:fs"), net = require("node:net"), dgram = require("node:dgram"), os = require("node:os");
const [core, nofile, fsize, dns, api, off] = process.argv.slice(1);
const octet = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const ipv4 = new RegExp("^" + octet + "(?:\\." + octet + "){3}$");
const read = (path) => { try { return fs.readFileSync(path, "utf8"); } catch { return ""; } };
const field = (name) => (read("/proc/self/status").split("\n").find((line) => line.startsWith(name + ":")) ?? "").slice(name.length + 1).trim();
const tcp = (host, port) => new Promise((done) => {
  if (!ipv4.test(host ?? "") || !(port >= 1 && port <= 65535)) { done("skipped"); return; }
  const socket = net.connect({ host, port, timeout: 1500 });
  const end = (result) => { socket.destroy(); done(result); };
  socket.once("connect", () => end("open"));
  socket.once("timeout", () => end("closed"));
  socket.once("error", () => end("closed"));
});
const udpDns = (host) => new Promise((done) => {
  if (!ipv4.test(host ?? "")) { done("skipped"); return; }
  const socket = dgram.createSocket("udp4");
  const end = (result) => { clearTimeout(timer); socket.close(); done(result); };
  const timer = setTimeout(() => end("none"), 1500);
  socket.once("message", () => end("answer"));
  socket.once("error", () => end("none"));
  // One A query for probe.invalid, recursion desired.
  const query = Buffer.from([0x61, 0x63, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 5, 112, 114, 111, 98, 101, 7, 105, 110, 118, 97, 108, 105, 100, 0, 0, 1, 0, 1]);
  socket.send(query, 53, host, (error) => { if (error) end("none"); });
});
const [offHost, offPort] = (off ?? "").split(":"), [apiHost, apiPort = "443"] = (api ?? "").split(":");
Promise.all([tcp(dns, 53), udpDns(dns), tcp(apiHost, Number(apiPort)), tcp(offHost, Number(offPort))]).then(([dnsTcp, dnsUdp, apiTcp, offCluster]) => {
  const line = JSON.stringify({
    probe: 1, uid: process.getuid(), gid: process.getgid(), hostname: os.hostname().slice(0, 64),
    env: Object.keys(process.env).sort().slice(0, 32).map((key) => key.slice(0, 64)),
    ulimit: { core, nofile, fsize }, procVersion: read("/proc/version").split("\n")[0].slice(0, 256),
    seccomp: field("Seccomp"), noNewPrivs: field("NoNewPrivs"), egress: { dnsTcp, dnsUdp, apiTcp, offCluster },
  }) + "\n";
  let written = false;
  try { fs.accessSync("/dev/termination-log", fs.constants.W_OK); fs.writeFileSync("/dev/termination-log", line); written = true; } catch {}
  if (!written) process.stdout.write(line);
});
' -- "$core" "$nofile" "$fsize" "${1-}" "${2-}" "${3-}"
