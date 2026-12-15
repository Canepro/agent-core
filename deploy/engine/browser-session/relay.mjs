// A Kubernetes session Pod's front door (ADR 0081 section 11, amendment of 14 December 2026). The Pod has no attach:
// the runner reaches the driver over one TCP connection instead. Arguments: the port, the session's secret (32 random
// bytes, hex, which only this Pod's spec and the runner hold), then drive.mjs's own (idle, end and, online, the proxy).
// One connection only. Each side proves it holds the secret without sending it: the runner sends a nonce, the relay
// answers with an HMAC of it under the secret and a nonce of its own, and the runner answers that one. Only then does
// the relay write the staged files (offline) under /stage and pipe the connection to the driver's stdin and stdout.
// It prints nothing, and any fault, a second connection, a wrong answer or the end of the first ends the Pod.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";

const [port, secret, idle, end, proxy] = process.argv.slice(2);
const online = proxy !== undefined;
const maxLine = 16 * 1024 * 1024;
const quit = () => process.exit(1);
process.on("uncaughtException", quit);
if (!/^\d{2,5}$/.test(port ?? "") || !/^[0-9a-f]{64}$/.test(secret ?? "") || !/^\d+$/.test(idle ?? "") || !/^\d+$/.test(end ?? "")) quit();
// Nobody proved the secret within the idle time (at most a minute): the Pod ends rather than wait for its deadline.
// A verified runner clears it; from then on the driver's own idle and end rules decide.
const unclaimed = setTimeout(quit, Math.min(60, Number(idle)) * 1000);
const key = Buffer.from(secret, "hex");
/** The answer to a nonce, under the secret and the answering side's role, so one side's answer never serves the other. */
const answer = (role, nonce) => createHmac("sha256", key).update(`agent-core-session-relay:v2:${role}:${nonce}`).digest();
const nonce = randomBytes(32).toString("hex");

/** Every staged path: relative, at most seven parts, none empty, `.`, `..`, a backslash or NUL, and no file under a file. */
function checked(files) {
  if (!Array.isArray(files) || files.length === 0 || files.length > 200) return undefined;
  const paths = new Set(files.map((file) => file?.path));
  if (paths.size !== files.length) return undefined;
  for (const file of files) {
    const { path, data } = file ?? {};
    if (typeof path !== "string" || typeof data !== "string" || path.length > 4096 || path.includes("\\") || path.includes("\0")) return undefined;
    const parts = path.split("/");
    if (parts.length > 7 || parts.some((part) => !part || part === "." || part === "..")) return undefined;
    if (parts.some((_, index) => index > 0 && paths.has(parts.slice(0, index).join("/")))) return undefined;
  }
  return files;
}

const server = createServer({ pauseOnConnect: false }, (socket) => {
  server.close();
  server.on("connection", (other) => { other.destroy(); quit(); });
  socket.on("error", quit).on("close", quit);
  let buffered = Buffer.alloc(0), stage = 0;
  const onData = async (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > maxLine) quit();
    for (let lf = buffered.indexOf(10); lf >= 0 && stage < 2; lf = buffered.indexOf(10)) {
      const line = buffered.subarray(0, lf).toString("utf8");
      buffered = buffered.subarray(lf + 1);
      if (stage === 0) {
        // The runner's challenge: a fresh nonce. Answered before anything else is read.
        if (!/^[0-9a-f]{64}$/.test(line)) quit();
        socket.write(answer("relay", line).toString("hex") + " " + nonce + "\n");
        stage = -1;
      } else if (stage === -1) {
        // The runner's answer to the relay's nonce: only the holder of the secret can give it.
        const given = /^[0-9a-f]{64}$/.test(line) ? Buffer.from(line, "hex") : Buffer.alloc(32);
        if (!timingSafeEqual(given, answer("runner", nonce))) quit();
        clearTimeout(unclaimed);
        stage = online ? 2 : 1;
      } else {
        socket.off("data", listener);
        socket.pause();
        let files;
        try { files = checked(JSON.parse(line)?.files); } catch { quit(); }
        if (files === undefined) quit();
        for (const file of files) {
          const target = join("/stage", file.path);
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          await writeFile(target, Buffer.from(file.data, "base64"), { mode: 0o600, flag: "wx" });
        }
        stage = 2;
      }
    }
    if (stage < 2) return;
    socket.off("data", listener);
    const args = ["/opt/agent-browser/drive.mjs", idle, end, ...(online ? [proxy] : [])];
    const driver = spawn("/usr/local/bin/node", args, { stdio: ["pipe", "pipe", "ignore"] });
    driver.on("exit", quit).on("error", quit);
    driver.stdin.on("error", quit);
    if (buffered.length > 0) driver.stdin.write(buffered);
    socket.pipe(driver.stdin);
    driver.stdout.pipe(socket);
    socket.resume();
  };
  const listener = (chunk) => { void onData(chunk).catch(quit); };
  socket.on("data", listener);
});
server.on("error", quit).listen(Number(port), "0.0.0.0");
