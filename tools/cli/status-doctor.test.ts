import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deriveResponseKey, nonceHeader, responseSignatureHeader, signResponse } from "../../service/sandbox-runner/protocol.ts";

// `agent-core status doctor` as an operator runs it inside the engine's image: the real CLI process, the engine's own
// settings, and a runner on a real Unix socket that signs (or does not sign) its doctor answer with the shared secret.
// It protects the answers an operator acts on; a mapping that reads a not-ready runner as down, an unsigned answer
// as ready, or a ready runner's false check as OK breaks it.

const entry = resolve(import.meta.dirname, "main.ts");
const dir = mkdtempSync(join(tmpdir(), "status-doctor-"));
const secret = "synthetic-runner-secret-0123456789abcdef";
const secretFile = join(dir, "sandbox_secret");
writeFileSync(secretFile, secret, { mode: 0o600 });
const sock = join(dir, "rpc.sock");
let mode: "ready" | "unbounded" | "not-ready" | "unsigned" = "ready";
let customReport: Record<string, unknown> | undefined;
const report = { isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, diagnosis: "synthetic", workspaceMountOk: true, workspaceQuotaBacked: true, browser: false };
const server: Server = createServer((req, res) => {
  const body = JSON.stringify(customReport ?? (mode === "not-ready" ? { ...report, ready: false, reason: "isolation-unavailable" }
    : { ...report, ready: true, workspaceQuotaBacked: mode !== "unbounded" }));
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (mode !== "unsigned") headers[responseSignatureHeader] = signResponse(deriveResponseKey(secret), String(req.headers[nonceHeader] ?? ""), 200, body);
  res.writeHead(200, headers).end(body);
});
beforeAll(async () => { await new Promise<void>((done) => { server.listen(sock, done); }); });
afterAll(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const doctor = async (settings: Record<string, string>) => {
  const env = { AGENT_CORE_CLI_IMAGE: "1", HOME: dir, NO_COLOR: "1", ...settings };
  const done = await promisify(execFile)(process.execPath, [entry, "status", "doctor", "--json"], { env }).then(
    (out) => ({ code: 0, stdout: out.stdout }), (error: unknown) => error as { code: number; stdout: string });
  return { code: done.code, ...(JSON.parse(done.stdout) as { state: string; answer: string; evidence: string[] }) };
};

describe("agent-core status doctor inside the engine's image", () => {
  const settings = { TOKEN_AGENT_SANDBOX_URL: `unix:${sock}`, TOKEN_AGENT_SANDBOX_SECRET_FILE: secretFile };

  it("answers OK, BLOCKED, ERROR or ATTENTION from the signed doctor call, with fixed fields only", async () => {
    mode = "ready";
    const ready = await doctor(settings);
    expect(ready).toMatchObject({ code: 0, state: "OK" });
    expect(ready.evidence).toEqual([
      "isolation container",
      "workspace on its own mount yes",
      "workspace size-bounded yes",
      "egress unknown",
      "browser unavailable or disabled",
    ]);
    expect(JSON.stringify(ready)).not.toContain(dir);

    // A runner that says ready while reporting a false check is not taken at its word.
    mode = "unbounded";
    expect(await doctor(settings)).toMatchObject({ code: 1, state: "ATTENTION", evidence: expect.arrayContaining(["workspace size-bounded no"]) as unknown });

    mode = "not-ready";
    expect(await doctor(settings)).toMatchObject({ code: 2, state: "BLOCKED", evidence: expect.arrayContaining(["isolation container · reason isolation-unavailable"]) as unknown });

    mode = "unsigned";
    const unsigned = await doctor(settings);
    expect(unsigned).toMatchObject({ code: 3, state: "ERROR", answer: expect.stringContaining("(auth)") as unknown });
    expect(unsigned.evidence).toEqual(["isolation unknown · reason auth"]);

    expect(await doctor({})).toMatchObject({ code: 1, state: "ATTENTION" });
  });

  it("distinguishes missing, disabled, unavailable, opt-in and available egress and browser isolation without changing readiness", async () => {
    const onlineMeta = {
      commandImage: `sha256:${"a".repeat(64)}`, runnerRevision: "b".repeat(64),
      incarnation: "synthetic-incarnation-01", liveSessions: ["c".repeat(64)], browserImageBuilt: "2026-12-01",
    };
    mode = "ready";
    try {
      customReport = { ...report, ready: true, browser: true };
      const olderBrowser = await doctor(settings);
      expect(olderBrowser).toMatchObject({ code: 0, state: "OK" });
      expect(olderBrowser.evidence).toContain("egress unknown");
      expect(olderBrowser.evidence).toContain("browser online isolation unknown");

      customReport = { ...report, ...onlineMeta, ready: true, egress: false, internetCeiling: "none", browser: false, browserOnlineIsolation: "gvisor" };
      const disabled = await doctor(settings);
      expect(disabled).toMatchObject({ code: 0, state: "OK" });
      expect(disabled.evidence).toContain("egress disabled · internet ceiling none");
      expect(disabled.evidence).toContain("browser unavailable or disabled");
      const rawDisabled = JSON.stringify(disabled);
      for (const secretLike of [onlineMeta.commandImage, onlineMeta.runnerRevision, onlineMeta.incarnation, "c".repeat(64), "2026-12-01", "synthetic", dir]) {
        expect(rawDisabled).not.toContain(secretLike);
      }

      customReport = { ...report, ...onlineMeta, ready: true, runsc: true, egress: false, internetCeiling: "allow-list", browser: true, browserOnlineIsolation: "gvisor" };
      const listedOnly = await doctor(settings);
      expect(listedOnly).toMatchObject({ code: 0, state: "OK" });
      expect(listedOnly.evidence).toContain("egress unavailable · internet ceiling allow-list");
      expect(listedOnly.evidence).toContain("browser online isolation gvisor · runsc listed (unprobed)");

      customReport = { ...report, ...onlineMeta, ready: true, runsc: false, egress: true, internetCeiling: "allow-list", browser: true, browserOnlineIsolation: "gvisor" };
      const onlineRefused = await doctor(settings);
      expect(onlineRefused).toMatchObject({ code: 0, state: "OK" });
      expect(onlineRefused.evidence).toContain("egress available · internet ceiling allow-list");
      expect(onlineRefused.evidence).toContain("browser online isolation unavailable · reason online-isolation");

      customReport = { ...report, ready: true, runsc: false, egress: false, internetCeiling: "none", browser: true, browserOnlineIsolation: "container" };
      const optIn = await doctor(settings);
      expect(optIn).toMatchObject({ code: 0, state: "OK" });
      expect(optIn.evidence).toContain("egress disabled · internet ceiling none");
      expect(optIn.evidence).toContain("browser online isolation container-opt-in");

      customReport = { ...report, ready: true, isolation: "gvisor", runsc: true, runtimeFingerprintOk: true, egress: false, internetCeiling: "none", browser: true, browserOnlineIsolation: "gvisor" };
      const gvisor = await doctor(settings);
      expect(gvisor).toMatchObject({ code: 0, state: "OK" });
      expect(gvisor.evidence).toContain("browser online isolation gvisor");
    } finally {
      customReport = undefined;
    }
  });
});
