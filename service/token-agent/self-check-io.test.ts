import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { definitionDigest, type Definition } from "../connections/listing.ts";
import {
  addConnector, classifyTool, dropsFileFor, emptyRegistry, fingerprintKeyFor, readFingerprintKey,
  recordListing, writeDrops, writeRegistry,
} from "../connectors/registry.ts";
import { connectorRuntime } from "../connectors/runtime.ts";
import { credentialFingerprint } from "../consumers/connector.ts";
import { singleRouteCatalogue, type CatalogueRoute, type RouteCatalogue } from "../model-catalogue.ts";
import {
  deriveRequestKey, deriveResponseKey, nonceHeader, responseSignatureHeader, signResponse,
} from "../sandbox-runner/protocol.ts";
import { managedKey, seal } from "../secrets/types.ts";
import type { CommandSettings } from "../workspace/config.ts";
import { type HeldKey, routePlans } from "./model-routes.ts";
import { checkConnectors, checkModelProbes, checkMounts, checkSandboxRunner } from "./self-check-io.ts";

// Boundary tests for Steps 5-8 (`self-check-io.ts`): unpaid model probes and
// deadline-bounded probe timeouts, shared-key OpenRouter ceiling sums,
// total-key applyRead, read-only connector checks (zero .drops.json/.key
// writes), claimed-tokens mount checks preserving .tmp files, and real signed
// Unix-socket sandbox-runner `/v1/doctor` checks.

const dirs: string[] = [];
const httpServers: Server[] = [];
afterEach(async () => {
  for (const srv of httpServers.splice(0)) {
    srv.closeAllConnections();
    await new Promise<void>((resolve) => { srv.close(() => { resolve(); }); });
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => { const dir = mkdtempSync(join(tmpdir(), "self-check-io-")); dirs.push(dir); return dir; };

const openRouterRoute = (id: `${string}/${string}`, keyFile: string, dailyCapNanoUsd: number): CatalogueRoute => ({
  id, enabled: true, keyFile,
  model: {
    provider: "openrouter", id: id.slice("openrouter/".length), apiKey: managedKey, routeClass: "priced",
    dailyCapNanoUsd, dataPolicy: { dataCollection: "deny", zdr: false },
  },
});

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("checkModelProbes (Step 5)", () => {
  it("handles 200/401/403 probes, --strict-routes degradation vs failure, and deadline-bounded probe timeout", async () => {
    const r1 = openRouterRoute("openrouter/model-a", "/run/secrets/k1", 5_000_000_000);
    const r2: CatalogueRoute = {
      id: "openai/gpt-mini", enabled: true, keyFile: "/run/secrets/k2",
      model: { provider: "openai", id: "gpt-mini", apiKey: managedKey, routeClass: "unmetered", dailyCallCap: 100, dataPolicy: { class: "provider-attested" } },
    };
    const catalogue: RouteCatalogue = { setting: "TOKEN_AGENT_MODEL_ROUTES_FILE", version: 1, routes: [r1, r2] };
    const keys = new Map<string, HeldKey>([
      [r1.id, { credential: seal("synthetic-openrouter-probe-0001") }],
      [r2.id, { credential: seal("synthetic-openai-probe-0002") }],
    ]);
    const plans = routePlans(catalogue, undefined, undefined);
    const fetchOneDown: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return url.includes("openrouter") ? new Response("", { status: 200 }) : new Response("", { status: 401 });
    };
    const degraded = await checkModelProbes({
      catalogue, keys, plans, hostBudget: undefined, keySeconds: undefined, teamName: "default-seat",
      strictRoutes: false, env: {}, fetchImpl: fetchOneDown, deadlineAt: Date.now() + 10_000,
    });
    expect(degraded).toMatchObject({ status: "degraded", reason: "model-route-probe-failed", counts: { enabled: 2, probed: 2, healthy: 1 } });

    const strict = await checkModelProbes({
      catalogue, keys, plans, hostBudget: undefined, keySeconds: undefined, teamName: "default-seat",
      strictRoutes: true, env: {}, fetchImpl: fetchOneDown, deadlineAt: Date.now() + 10_000,
    });
    expect(strict).toMatchObject({ status: "fail", reason: "model-route-probe-failed", counts: { healthy: 1 } });

    const all403 = await checkModelProbes({
      catalogue, keys, plans, hostBudget: undefined, keySeconds: undefined, teamName: "default-seat",
      strictRoutes: false, env: {}, fetchImpl: async () => new Response("", { status: 403 }), deadlineAt: Date.now() + 10_000,
    });
    expect(all403).toMatchObject({ status: "fail", reason: "model-route-probe-failed", counts: { healthy: 0 } });

    // Deadline bounds each routeProbe AbortSignal instead of waiting a fixed 5000ms.
    const hangingFetch: typeof fetch = (_input, init) => new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted === true) { reject(sig.reason instanceof Error ? sig.reason : new Error("aborted")); return; }
      sig?.addEventListener("abort", () => { reject(sig.reason instanceof Error ? sig.reason : new Error("aborted")); }, { once: true });
    });
    const t0 = Date.now();
    const timedOut = await checkModelProbes({
      catalogue, keys, plans, hostBudget: undefined, keySeconds: undefined, teamName: "default-seat",
      strictRoutes: false, env: {}, fetchImpl: hangingFetch, deadlineAt: t0 + 200,
    });
    expect(timedOut).toMatchObject({ status: "fail", reason: "model-route-probe-failed", counts: { healthy: 0 } });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("sums shared-key OpenRouter ceilings and rejects zero-remaining or bad total-key reads", async () => {
    const sharedKey = "/run/secrets/shared-or";
    const r1 = openRouterRoute("openrouter/a", sharedKey, 3_000_000_000);
    const r2 = openRouterRoute("openrouter/b", sharedKey, 4_000_000_000);
    const catalogue: RouteCatalogue = { setting: "TOKEN_AGENT_MODEL_ROUTES_FILE", version: 1, routes: [r1, r2] };
    const keys = new Map<string, HeldKey>([
      [r1.id, { credential: seal("synthetic-openrouter-shared-0001") }],
      [r2.id, { credential: seal("synthetic-openrouter-shared-0001") }],
    ]);
    const plans = routePlans(catalogue, undefined, 60);
    const passDaily = await checkModelProbes({
      catalogue, keys, plans, hostBudget: undefined, keySeconds: 60, teamName: "default-seat", strictRoutes: true, env: {},
      fetchImpl: async () => jsonResponse(200, { data: { limit: 6, limit_reset: "daily", limit_remaining: 5, usage: 1 } }),
      deadlineAt: Date.now() + 10_000,
    });
    expect(passDaily).toMatchObject({ status: "ok", counts: { healthy: 2 } });

    const failAboveSum = await checkModelProbes({
      catalogue, keys, plans, hostBudget: undefined, keySeconds: 60, teamName: "default-seat", strictRoutes: false, env: {},
      fetchImpl: async () => jsonResponse(200, { data: { limit: 8, limit_reset: "daily", limit_remaining: 8, usage: 0 } }),
      deadlineAt: Date.now() + 10_000,
    });
    expect(failAboveSum).toMatchObject({ status: "fail", reason: "model-route-probe-failed", counts: { healthy: 0 } });

    const single = singleRouteCatalogue(r1.model, { input: 1, cachedInput: 0, output: 1 });
    const singleKeys = new Map<string, HeldKey>([[single.routes[0]!.id, { credential: seal("synthetic-openrouter-total-0001") }]]);
    const singlePlans = routePlans(single, 10_000_000_000, 60);
    const zeroRemaining = await checkModelProbes({
      catalogue: single, keys: singleKeys, plans: singlePlans, hostBudget: 10_000_000_000, keySeconds: 60,
      teamName: "default-seat", strictRoutes: false, env: {},
      fetchImpl: async () => jsonResponse(200, { data: { limit: 10, limit_reset: null, limit_remaining: 0, usage: 10 } }),
      deadlineAt: Date.now() + 10_000,
    });
    expect(zeroRemaining).toMatchObject({ status: "fail", reason: "model-route-probe-failed", counts: { healthy: 0 } });

    const positiveRemaining = await checkModelProbes({
      catalogue: single, keys: singleKeys, plans: singlePlans, hostBudget: 10_000_000_000, keySeconds: 60,
      teamName: "default-seat", strictRoutes: false, env: {},
      fetchImpl: async () => jsonResponse(200, { data: { limit: 10, limit_reset: null, limit_remaining: 2.5, usage: 7.5 } }),
      deadlineAt: Date.now() + 10_000,
    });
    expect(positiveRemaining).toMatchObject({ status: "ok", counts: { healthy: 1 } });
  });
});

describe("checkConnectors (Step 6, zero disk writes)", () => {
  const def: Definition = { name: "lookup", description: "Reads item", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { id: { type: "string", maxLength: 16 } } } };

  function seedConnector(dir: string, opts: { withKey?: boolean; seedFp?: boolean; secretMode?: number; tokenValue?: string; legacy?: boolean } = {}) {
    const regFile = join(dir, "connectors.json");
    const tokenVal = opts.tokenValue ?? "synthetic-connector-secret-1234";
    writeFileSync(join(dir, "token-file"), tokenVal + "\n", { mode: opts.secretMode ?? 0o600 });
    chmodSync(join(dir, "token-file"), opts.secretMode ?? 0o600);
    if (opts.legacy === true) {
      const v1 = { version: 1, connectors: [{ name: "crm", origin: "https://mcp.example.invalid", path: "/mcp", auth: "bearer", secret: "file:token-file", tools: [{ name: "lookup", readOnly: true, digest: definitionDigest(def), definition: def, note: "Reads one item from the catalog.", arguments: { id: { type: "string", maxLength: 16 } } }], refused: [] }], zones: [] };
      writeFileSync(regFile, JSON.stringify(v1), { mode: 0o600 });
      return { regFile, secrets: { dir } };
    }
    const key = opts.withKey === false ? undefined : readFingerprintKey(regFile, true);
    let reg = addConnector(emptyRegistry, { name: "crm", url: "https://mcp.example.invalid/mcp", auth: "bearer", secret: "file:token-file" });
    reg = recordListing(reg, "crm", [def]).registry;
    reg = classifyTool(reg, "crm", "lookup", "free-read", "ops.admin");
    if (opts.seedFp !== false && key !== undefined) {
      const c = reg.connectors[0]!;
      const fp = credentialFingerprint(key, c.registrationId, { token: seal(tokenVal) });
      reg = { ...reg, connectors: [{ ...c, fingerprint: fp }] };
    }
    writeRegistry(regFile, reg, "absent");
    return { regFile, secrets: { dir }, connector: reg.connectors[0]! };
  }

  it("passes valid seeded connector and never mutates .drops.json or creates .key files", () => {
    const dir = scratch();
    const { regFile, secrets } = seedConnector(dir);
    const dropsPath = dropsFileFor(regFile);
    writeDrops(dropsPath, { drops: [{ connector: "gone", tool: "old", digest: "a".repeat(64) }], credentialInvalidations: [] });
    const beforeDrops = readFileSync(dropsPath, "utf8");
    const rt = connectorRuntime({ registryFile: regFile, secrets, agents: [], log: () => undefined, readOnly: true });
    expect(rt.admissible("connection_crm_lookup")).toBe(true);
    expect(checkConnectors({ registryFile: regFile, secrets, actionsOn: false })).toMatchObject({ status: "ok", counts: { connectors: 1, open: 1, credentialed: 1 } });
    expect(readFileSync(dropsPath, "utf8")).toBe(beforeDrops);
  });

  it("surfaces unmigrated, unseeded, invalidated, 0440 open secret, mismatch, and missing .key without creating .key", () => {
    const leg = seedConnector(scratch(), { legacy: true });
    expect(checkConnectors({ registryFile: leg.regFile, secrets: leg.secrets, actionsOn: false })).toMatchObject({ status: "fail", reason: "connector-registration-migration-required" });

    const unseeded = seedConnector(scratch(), { seedFp: false });
    expect(checkConnectors({ registryFile: unseeded.regFile, secrets: unseeded.secrets, actionsOn: false })).toMatchObject({ status: "fail", reason: "connector-credential-unseeded" });

    const inv = seedConnector(scratch());
    writeDrops(dropsFileFor(inv.regFile), { drops: [], credentialInvalidations: [{ registrationId: inv.connector!.registrationId, credentialGeneration: inv.connector!.credentialGeneration, fingerprint: inv.connector!.fingerprint! }] });
    expect(checkConnectors({ registryFile: inv.regFile, secrets: inv.secrets, actionsOn: false })).toMatchObject({ status: "fail", reason: "connector-credential-invalidated" });

    const openSec = seedConnector(scratch(), { secretMode: 0o440 });
    expect(checkConnectors({ registryFile: openSec.regFile, secrets: openSec.secrets, actionsOn: false })).toMatchObject({ status: "fail", reason: "connector-secret-open" });

    const d5 = scratch();
    const mismatch = seedConnector(d5);
    writeFileSync(join(d5, "token-file"), "rotated-unseeded-secret-9999\n", { mode: 0o600 });
    expect(checkConnectors({ registryFile: mismatch.regFile, secrets: mismatch.secrets, actionsOn: false })).toMatchObject({ status: "fail", reason: "connector-credential-mismatch" });

    const noKey = seedConnector(scratch());
    rmSync(fingerprintKeyFor(noKey.regFile));
    expect(checkConnectors({ registryFile: noKey.regFile, secrets: noKey.secrets, actionsOn: false })).toMatchObject({ status: "fail", reason: "connector-fingerprint-key-unreadable" });
    expect(existsSync(fingerprintKeyFor(noKey.regFile))).toBe(false);
  });
});

describe("checkMounts (Step 7) and checkSandboxRunner (Step 8)", () => {
  it("validates workspace & claimed-tokens mounts read-only while preserving .tmp files", () => {
    const root = scratch();
    const wsDir = mkdtempSync(join(root, "ws-"));
    const claimsDir = mkdtempSync(join(root, "claims-"));
    chmodSync(wsDir, 0o700);
    chmodSync(claimsDir, 0o700);
    writeFileSync(join(claimsDir, "seat-1.token"), "synthetic-bot-token\n", { mode: 0o600 });
    writeFileSync(join(claimsDir, "seat-1.ack"), "claim-1\n", { mode: 0o600 });
    const tmpFile = join(claimsDir, ".seat-1.uuid.tmp");
    writeFileSync(tmpFile, "in-progress", { mode: 0o600 });

    expect(checkMounts({ workspaceRoot: wsDir, claimsDir })).toMatchObject({ status: "ok", counts: { workspace: 1, claimsDir: 1, claimFiles: 2 } });
    expect(existsSync(tmpFile)).toBe(true);

    chmodSync(wsDir, 0o770);
    expect(checkMounts({ workspaceRoot: wsDir, claimsDir: undefined })).toMatchObject({ status: "fail", reason: "mount-unsafe", setting: "TOKEN_AGENT_WORKSPACE_ROOT" });

    chmodSync(join(claimsDir, "seat-1.token"), 0o644);
    expect(checkMounts({ workspaceRoot: undefined, claimsDir })).toMatchObject({ status: "fail", reason: "mount-unsafe", setting: "TOKEN_AGENT_CLAIMED_TOKENS_DIR" });

    rmSync(join(claimsDir, "seat-1.token"));
    symlinkSync(tmpFile, join(claimsDir, "seat-1.token"));
    expect(checkMounts({ workspaceRoot: undefined, claimsDir })).toMatchObject({ status: "fail", reason: "mount-unsafe", setting: "TOKEN_AGENT_CLAIMED_TOKENS_DIR" });
  });

  it("checks signed /v1/doctor responses over a real Unix socket and bounds timeouts", async () => {
    const dir = scratch();
    const sock = join(dir, "runner.sock");
    const secret = "synthetic-runner-secret-0123456789abcdef";
    const keys = { requestKey: deriveRequestKey(secret), responseKey: deriveResponseKey(secret) };
    let mode: "ok" | "not-ready" | "unsigned" | "hang" = "ok";

    const srv = createServer((req, res) => {
      if (mode === "hang") return;
      const nonce = String(req.headers[nonceHeader] ?? "");
      const body = JSON.stringify(mode === "not-ready"
        ? { ready: false, isolation: "gvisor", docker: false, runsc: false, kvm: false, seccomp: false, reason: "isolation-unavailable", diagnosis: "unavailable", browser: false }
        : { ready: true, isolation: "gvisor", docker: true, runsc: true, kvm: false, seccomp: true, diagnosis: "ok", workspaceMountOk: true, workspaceQuotaBacked: true, browser: false });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (mode !== "unsigned") headers[responseSignatureHeader] = signResponse(keys.responseKey, nonce, 200, body);
      res.writeHead(200, headers).end(body);
    });
    httpServers.push(srv);
    await new Promise<void>((resolve) => { srv.listen(sock, resolve); });

    const cmd: CommandSettings = { target: `unix:${sock}`, keys, timeoutSeconds: 300, maxOutputBytes: 65_536, ioMode: "bind", internet: { mode: "none", revision: "0".repeat(64) } };
    // The report's fixed fields ride on the check, for the self-check line and `agent-core status doctor`; the
    // diagnosis text and anything else the runner says stay behind.
    const ok = await checkSandboxRunner(cmd, 30_000);
    expect(ok).toMatchObject({ status: "ok", sandbox: { isolation: "gvisor", workspaceMountOk: true, workspaceQuotaBacked: true, browser: false } });
    // Only what the runner reported: an absent field set to undefined would print as "unloggable" in the log line.
    expect(Object.keys(ok.sandbox ?? {}).sort()).toEqual(["browser", "isolation", "workspaceMountOk", "workspaceQuotaBacked"]);
    expect(JSON.stringify(ok)).not.toContain("diagnosis");

    mode = "not-ready";
    expect(await checkSandboxRunner(cmd, 2500)).toMatchObject({ status: "fail", reason: "sandbox-not-ready", sandbox: { isolation: "gvisor", doctorReason: "isolation-unavailable" } });

    mode = "unsigned";
    const unsigned = await checkSandboxRunner(cmd, 2500);
    expect(unsigned).toMatchObject({ status: "fail", reason: "sandbox-not-ready", errorClass: "RunnerError", sandbox: { doctorReason: "auth" } });
    expect(Object.keys(unsigned.sandbox ?? {})).toEqual(["doctorReason"]);

    mode = "hang";
    const t0 = Date.now();
    expect(await checkSandboxRunner(cmd, 200)).toMatchObject({ status: "fail", reason: "sandbox-not-ready", errorClass: "RunnerError" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("maps bounded egress and browser online isolation facts without leaking runner metadata or making false online claims", async () => {
    const dir = scratch();
    const sock = join(dir, "runner-readout.sock");
    const secret = "synthetic-runner-secret-0123456789abcdef";
    const keys = { requestKey: deriveRequestKey(secret), responseKey: deriveResponseKey(secret) };
    const base = {
      ready: true, isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true,
      diagnosis: "synthetic-runner-diagnosis", workspaceMountOk: true, workspaceQuotaBacked: true, browser: false,
    };
    const onlineMeta = {
      commandImage: `sha256:${"a".repeat(64)}`, runnerRevision: "b".repeat(64),
      incarnation: "synthetic-incarnation-01", liveSessions: ["c".repeat(64)], browserImageBuilt: "2026-12-01",
    };
    let payload: Record<string, unknown> = base;
    const srv = createServer((req, res) => {
      const nonce = String(req.headers[nonceHeader] ?? "");
      const body = JSON.stringify(payload);
      res.writeHead(200, { "content-type": "application/json", [responseSignatureHeader]: signResponse(keys.responseKey, nonce, 200, body) }).end(body);
    });
    httpServers.push(srv);
    await new Promise<void>((resolve) => { srv.listen(sock, resolve); });
    const cmd: CommandSettings = { target: `unix:${sock}`, keys, timeoutSeconds: 300, maxOutputBytes: 65_536, ioMode: "bind", internet: { mode: "none", revision: "0".repeat(64) } };

    payload = { ...base, ...onlineMeta, egress: false, internetCeiling: "none", browser: false };
    const disabled = await checkSandboxRunner(cmd, 5000);
    expect(disabled).toMatchObject({
      status: "ok",
      sandbox: { isolation: "container", workspaceMountOk: true, workspaceQuotaBacked: true, internetCeiling: "none", egress: false, browser: false },
    });
    expect(Object.keys(disabled.sandbox ?? {}).sort()).toEqual(["browser", "egress", "internetCeiling", "isolation", "workspaceMountOk", "workspaceQuotaBacked"]);
    const serialized = JSON.stringify(disabled);
    for (const secretLike of [onlineMeta.commandImage, onlineMeta.runnerRevision, onlineMeta.incarnation, "c".repeat(64), "2026-12-01", "synthetic-runner-diagnosis"]) {
      expect(serialized).not.toContain(secretLike);
    }

    payload = { ...base, ...onlineMeta, isolation: "gvisor", runsc: true, egress: true, internetCeiling: "full", browser: true, browserOnlineIsolation: "gvisor" };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({
      status: "ok",
      sandbox: { isolation: "gvisor", internetCeiling: "full", egress: true, browser: true, browserOnlineIsolationState: "gvisor" },
    });

    // Configured ceilings without a complete ready online contract never claim egress is available, and non-canonical strings drop.
    payload = { ...base, ...onlineMeta, egress: false, internetCeiling: "allow-list" };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({ status: "ok", sandbox: { internetCeiling: "allow-list", egress: false } });

    payload = { ...base, commandImage: onlineMeta.commandImage, runnerRevision: onlineMeta.runnerRevision, egress: true, internetCeiling: "allow-list" };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({ status: "ok", sandbox: { internetCeiling: "allow-list", egress: false } });

    payload = { ...base, ...onlineMeta, egress: true, internetCeiling: "none" };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({ status: "ok", sandbox: { internetCeiling: "none", egress: false } });

    payload = { ...base, commandImage: onlineMeta.commandImage, internetCeiling: "allow-list" };
    const ceilingOnly = await checkSandboxRunner(cmd, 5000);
    expect(ceilingOnly).toMatchObject({ status: "ok", sandbox: { internetCeiling: "allow-list" } });
    expect("egress" in (ceilingOnly.sandbox ?? {})).toBe(false);

    payload = { ...base, ...onlineMeta, egress: true, internetCeiling: "https://untrusted.invalid/v1" };
    const badCeiling = await checkSandboxRunner(cmd, 5000);
    expect(badCeiling).toMatchObject({ status: "ok", sandbox: { egress: false } });
    expect("internetCeiling" in (badCeiling.sandbox ?? {})).toBe(false);
    expect(JSON.stringify(badCeiling)).not.toContain("untrusted.invalid");

    // Browser online isolation distinguishes refusal, explicit opt-in, Docker-unreachable unknown, older-runner absence and disabled browser.
    payload = { ...base, browser: true, browserOnlineIsolation: "gvisor", docker: true, runsc: false };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({ status: "ok", sandbox: { browser: true, browserOnlineIsolationState: "online-isolation" } });

    payload = { ...base, browser: true, browserOnlineIsolation: "container", docker: true, runsc: false };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({ status: "ok", sandbox: { browser: true, browserOnlineIsolationState: "container-opt-in" } });

    payload = { ...base, ready: false, reason: "transport", browser: true, browserOnlineIsolation: "gvisor", docker: false, runsc: false };
    expect(await checkSandboxRunner(cmd, 5000)).toMatchObject({ status: "fail", sandbox: { browser: true, browserOnlineIsolationState: "unknown" } });

    payload = { ...base, browser: true };
    const olderBrowser = await checkSandboxRunner(cmd, 5000);
    expect(olderBrowser).toMatchObject({ status: "ok", sandbox: { browser: true } });
    expect("browserOnlineIsolationState" in (olderBrowser.sandbox ?? {})).toBe(false);

    payload = { ...base, browser: false, browserOnlineIsolation: "gvisor", docker: true, runsc: true };
    const browserOff = await checkSandboxRunner(cmd, 5000);
    expect(browserOff).toMatchObject({ status: "ok", sandbox: { browser: false } });
    expect("browserOnlineIsolationState" in (browserOff.sandbox ?? {})).toBe(false);
  });
});
