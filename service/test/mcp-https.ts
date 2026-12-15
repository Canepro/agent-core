import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function mcpReceiver(listen: RequestListener) {
  const dir = mkdtempSync(join(tmpdir(), "step5a-cert-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost", "-keyout", join(dir, "key"), "-out", join(dir, "crt")], { stdio: "ignore" });
    const ca = readFileSync(join(dir, "crt"));
    const server = createServer({ key: readFileSync(join(dir, "key")), cert: ca }, listen);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    return { server, ca, origin: "https://127.0.0.1:" + String((server.address() as AddressInfo).port) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
