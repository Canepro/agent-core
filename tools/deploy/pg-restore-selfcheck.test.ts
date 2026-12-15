import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { observeLog } from "../../service/log-line.ts";
import { ownershipKey, type PgDeployError } from "./pg-backup-receipt.ts";
import { runPgBackup } from "./pg-backup.ts";
import { readLatestOperation } from "./pg-operations.ts";
import { parseRestoreArgs } from "./pg-restore-args.ts";
import { runPostRestoreSelfCheck } from "./pg-restore-selfcheck.ts";
import { openFenceSession } from "./pg-restore-session.ts";
import { runPgRestore } from "./pg-restore.ts";
import { ownDatabase, ownPool } from "../../service/test/own-database.ts";
import { createLivePgFixture, type LivePgFixture } from "./pg-test-fixture.ts";

// Phase 3 post-restore self-check boundary tests (P1-1):
// 1. Live Postgres 18.6 direct restore driving REAL `service/token-agent/self-check.ts` with
//    forwarded DB env + cleared stale `AGENT_CORE_DATABASE_URL` (pass on healthy DB, fail closed on broken schema).
// 2. `--transport=kubectl-exec` one-shot Kubernetes Job derivation (zero RWO PVCs, self-check label,
//    redacted JSON log check, pass/fail, and Job cleanup).

// The file's own database: the fixture grants on it, and a grant on a database other files share races theirs.
const dbUrl = ownDatabase("pg_restore_selfcheck");
const adminPool = ownPool(dbUrl);
const fixtures: LivePgFixture[] = [];
const temps: string[] = [];
const savedEnv = { ...process.env };
const TOOLS_OFF = "weather_get,web_search,github_read_file,github_search_issues,github_read_issue,github_search_releases,github_latest_releases,github_search_code,github_compare,github_list_dir,jira_search,jira_read_issue";

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) Reflect.deleteProperty(process.env, key);
  Object.assign(process.env, savedEnv);
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  for (const f of fixtures) await f.cleanup();
});

function setupRealSelfCheckEnv(workDir: string): void {
  // The synthetic skills fixture, with a synthetic SKILL.md for every skill it pins.
  const pin = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../service/test/skills/pin.json"), "utf8")) as {
    repository: string; commit: string; skills: string[]; available?: string[];
  };
  const skillsDir = join(workDir, "skills-root");
  for (const skill of [...pin.skills, ...(pin.available ?? [])]) {
    mkdirSync(join(skillsDir, "skills", skill), { recursive: true });
    writeFileSync(join(skillsDir, "skills", skill, "SKILL.md"), `---\nname: ${skill}\ndescription: Synthetic\n---\nBody\n`);
  }
  writeFileSync(join(skillsDir, "pin.json"), JSON.stringify(pin));
  const relayFile = join(workDir, "relay.secret");
  const tokenFile = join(workDir, "bot.token");
  const regFile = join(workDir, "registry.json");
  writeFileSync(relayFile, "synthetic-relay-secret-0001\n", { mode: 0o600 });
  writeFileSync(tokenFile, "synthetic-bot-token-0001\n", { mode: 0o600 });
  writeFileSync(regFile, JSON.stringify({
    version: 1,
    agents: [{
      agent: {
        agentId: "seat-a", userId: "u-seat-a", username: "seat-a-bot", ownerUserId: "owner-1",
        status: "active", tokenState: "present",
        roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] },
        askerScope: { mode: "all_users", userIds: [] },
        behaviour: { team: "default-seat", flushMs: 2000, maxEditsPerTurn: 10 },
      },
      tokenFile,
    }],
  }), { mode: 0o600 });

  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AGENT_CORE_") || key.startsWith("TOKEN_AGENT_")) {
      if (key !== "AGENT_CORE_TEST_DATABASE_URL") Reflect.deleteProperty(process.env, key);
    }
  }
  // Deliberately set a bogus AGENT_CORE_DATABASE_URL and NO AGENT_CORE_DATABASE_HOST/PASSWORD/TOKEN_AGENT_SCHEMA
  // so Phase 3 can pass ONLY if pg-restore forwards direct DB env and clears AGENT_CORE_DATABASE_URL.
  Object.assign(process.env, {
    AGENT_CORE_TEAM: "default-seat",
    AGENT_CORE_TOOLS_OFF: TOOLS_OFF,
    AGENT_CORE_SKILLS_DIR: skillsDir,
    AGENT_CORE_DATABASE_URL: "postgres://wrong:wrong@127.0.0.1:1/wrong",
    AGENT_CORE_MODEL: "openrouter/anthropic/claude-sonnet-4",
    AGENT_CORE_OPENROUTER_API_KEY: "synthetic-openrouter-key-0001",
    AGENT_CORE_OPENROUTER_DATA_COLLECTION: "deny",
    AGENT_CORE_OPENROUTER_ZDR: "false",
    AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-secret-0001",
    AGENT_CORE_ROCKETCHAT_APP_URL: "https://rc.example.invalid/app",
    TOKEN_AGENT_RC_URL: "https://rc.example.invalid",
    TOKEN_AGENT_RELAY_SECRET_FILE: relayFile,
    TOKEN_AGENT_REGISTRY: regFile,
  });
}

describe("Phase 3 kubectl-exec one-shot self-check Job (P1-1)", () => {
  it("derives a PVC-free Job from Deployment/agent-core-engine, verifies redacted JSON, cleans up, and fails closed", async () => {
    const bin = mkdtempSync(join(tmpdir(), "pg-k8s-sc-"));
    chmodSync(bin, 0o700);
    temps.push(bin);
    const createdJobFile = join(bin, "created-job.json");
    const actionsFile = join(bin, "actions.log");
    const modeFile = join(bin, "mode.txt");
    writeFileSync(modeFile, "ok");

    const fakeDep = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "agent-core-engine", namespace: "support-staging" },
      spec: {
        template: {
          metadata: { labels: { "app.kubernetes.io/name": "agent-core-engine", "app.kubernetes.io/part-of": "rc", environment: "staging" } },
          spec: {
            securityContext: { runAsNonRoot: true, runAsUser: 1000, fsGroup: 1000 },
            containers: [{
              name: "engine",
              image: "registry.example.test/agent-core@sha256:abc",
              envFrom: [{ configMapRef: { name: "agent-core-engine-deadbeef" } }],
              volumeMounts: [
                { name: "tmp", mountPath: "/tmp" },
                { name: "run-secrets", mountPath: "/run/secrets", readOnly: true },
                { name: "agent-files", mountPath: "/var/lib/agent-core/files" },
                { name: "claimed-tokens", mountPath: "/var/lib/agent-core/claimed" },
              ],
            }],
            volumes: [
              { name: "tmp", emptyDir: { sizeLimit: "64Mi" } },
              { name: "run-secrets", projected: { defaultMode: 256, sources: [] } },
              { name: "agent-files", persistentVolumeClaim: { claimName: "agent-core-engine-agent-files" } },
              { name: "claimed-tokens", persistentVolumeClaim: { claimName: "agent-core-engine-claimed-tokens" } },
            ],
          },
        },
      },
    };
    const depFile = join(bin, "dep.json");
    writeFileSync(depFile, JSON.stringify(fakeDep));

    writeFileSync(
      join(bin, "kubectl"),
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
fs.appendFileSync(${JSON.stringify(actionsFile)}, args.join(" ") + "\\n");
if (args[2] === "get" && args[3] === "deployment/agent-core-engine") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(depFile)}, "utf8"));
  process.exit(0);
}
if (args[2] === "create") {
  fs.writeFileSync(${JSON.stringify(createdJobFile)}, fs.readFileSync(0, "utf8"));
  process.exit(0);
}
if (args[2] === "get" && args[3].startsWith("job/")) {
  const status = mode === "job-fail" ? { failed: 1 } : { succeeded: 1 };
  process.stdout.write(JSON.stringify({ status }));
  process.exit(0);
}
if (args[2] === "logs") {
  const ok = mode === "ok";
  process.stdout.write(JSON.stringify({ event: "token-agent-self-check", ok, mode: "post-restore", durationMs: 12, checks: [] }) + "\\n");
  process.exit(0);
}
if (args[2] === "delete") process.exit(0);
process.exit(1);
`,
      { mode: 0o700 },
    );

    process.env["PATH"] = `${bin}:${process.env["PATH"] ?? ""}`;
    const opId = randomUUID();
    const ok = await runPostRestoreSelfCheck({
      transport: "kubectl-exec", schema: "agent_memory", operationId: opId,
      skipNetwork: true, skipMounts: true,
      kubectl: { namespace: "support-staging", pod: "agent-core-engine-postgres-0", database: "agent_core", user: "agent_core" },
      timeoutMs: 15_000,
    });
    expect(ok).toBe(true);

    const job = JSON.parse(readFileSync(createdJobFile, "utf8")) as {
      kind: string;
      metadata: { name: string; labels: Record<string, string> };
      spec: { template: { spec: { restartPolicy: string; volumes: { name: string; persistentVolumeClaim?: unknown }[]; containers: { command: string[]; env: { name: string; value: string }[]; volumeMounts: { name: string }[] }[] } } };
    };
    expect(job.kind).toBe("Job");
    expect(job.metadata.labels["app.kubernetes.io/name"]).toBe("agent-core-engine-self-check");
    expect(job.spec.template.spec.restartPolicy).toBe("Never");
    expect(job.spec.template.spec.volumes.some((v) => v.persistentVolumeClaim !== undefined)).toBe(false);
    expect(job.spec.template.spec.containers[0]?.volumeMounts.map((m) => m.name)).toEqual(["tmp", "run-secrets"]);
    expect(job.spec.template.spec.containers[0]?.env).toContainEqual({ name: "TOKEN_AGENT_SCHEMA", value: "agent_memory" });
    expect(job.spec.template.spec.containers[0]?.command.at(-1)).toBe(opId);
    expect(readFileSync(actionsFile, "utf8")).toContain(`delete job/${job.metadata.name}`);

    // Fail closed when Job fails or redacted JSON reports ok: false.
    writeFileSync(modeFile, "job-fail");
    expect(await runPostRestoreSelfCheck({
      transport: "kubectl-exec", schema: "agent_memory", operationId: randomUUID(),
      skipNetwork: true, skipMounts: true,
      kubectl: { namespace: "support-staging", pod: "agent-core-engine-postgres-0", database: "agent_core", user: "agent_core" },
      timeoutMs: 15_000,
    })).toBe(false);

    writeFileSync(modeFile, "json-fail");
    expect(await runPostRestoreSelfCheck({
      transport: "kubectl-exec", schema: "agent_memory", operationId: randomUUID(),
      skipNetwork: true, skipMounts: true,
      kubectl: { namespace: "support-staging", pod: "agent-core-engine-postgres-0", database: "agent_core", user: "agent_core" },
      timeoutMs: 15_000,
    })).toBe(false);
  });

  it("rejects --self-check-script on CLI, fails closed on silent exit-0 scripts, and keeps kubectl-exec fence alive past timeoutMs (P3-2, P3-3)", async () => {
    const bin = mkdtempSync(join(tmpdir(), "pg-fence-sc-"));
    chmodSync(bin, 0o700);
    temps.push(bin);
    const silent = join(bin, "silent-ok.mjs");
    writeFileSync(silent, "process.exit(0);\n", { mode: 0o700 });
    let cliErr: unknown;
    try {
      parseRestoreArgs([
        "--backup-root=/tmp/b", "--backup-id=20261208T000000Z-aaaa1111", "--target=staging",
        "--password-file=/tmp/pw", `--self-check-script=${silent}`,
      ]);
    } catch (e: unknown) { cliErr = e; }
    expect(cliErr).toMatchObject({ exitClass: "usage" } satisfies Partial<PgDeployError>);
    expect(await runPostRestoreSelfCheck({
      transport: "direct", schema: "agent_memory", operationId: randomUUID(),
      skipNetwork: true, skipMounts: true, selfCheckScript: silent, timeoutMs: 10_000,
    })).toBe(false);

    const stdinLog = join(bin, "fence-stdin.log");
    const fakeKubectl = [
      "#!/bin/sh",
      `while IFS= read -r line; do printf '%s\\n' "$line" >> ${JSON.stringify(stdinLog)};`,
      "  case \"$line\" in *pg_try_advisory_lock*) printf '4242:true\\n' ;; *\\\\q*) exit 0 ;; esac; done",
    ].join("\n") + "\n";
    writeFileSync(join(bin, "kubectl"), fakeKubectl, { mode: 0o700 });
    process.env["PATH"] = `${bin}:${process.env["PATH"] ?? ""}`;
    const fence = await openFenceSession(
      { transport: "kubectl-exec", kubectl: { namespace: "support-staging", pod: "agent-core-engine-postgres-0", database: "agent_core", user: "agent_core" }, timeoutMs: 80 },
      randomUUID(), ownershipKey("agent_memory"),
    );
    try {
      await new Promise((r) => { setTimeout(r, 200); });
      expect(fence.alive()).toBe(true);
    } finally { await fence.release(); }
    expect(fence.alive()).toBe(false);
    expect(readFileSync(stdinLog, "utf8")).toContain("pg_advisory_unlock");
  });
});

describe.skipIf(adminPool === undefined)("Phase 3 live Postgres 18.6 restore through real service/token-agent/self-check.ts (P1-1)", () => {
  it("passes on healthy restored DB with forwarded DB env and fails closed on broken schema", async () => {
    if (adminPool === undefined || dbUrl === undefined) throw new Error("no test database");
    const fx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(fx);
    setupRealSelfCheckEnv(fx.workDir);

    // 1. Healthy schema (includes both mastra_threads and mastra_messages required by post-restore self-check).
    const init = await fx.connectRole();
    try {
      await init.query(`CREATE TABLE "${fx.schema}".mastra_messages (id text PRIMARY KEY, thread_id text NOT NULL)`);
    } finally { await init.end(); }

    const bkOk = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, target: "real-sc",
      schema: fx.schema, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: fx.direct,
    });
    const opOk = randomUUID();
    const res = await runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: fx.backupRoot, backupId: bkOk.backupId,
      target: "real-sc", schema: fx.schema, operationId: opOk, expectedTeam: "default-seat",
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      timeoutMs: 90_000, direct: fx.direct,
    });
    expect(res.restoreStrategy).toBe("drop-schema");
    expect(readLatestOperation(fx.backupRoot)).toMatchObject({ operationId: opOk, phase: "complete", result: "ok" });

    // 2. Broken schema (missing mastra_messages): backup & verify-db succeed, then REAL self-check.ts catches schema-drift and fails closed!
    const brokenFx = await createLivePgFixture(adminPool, dbUrl);
    fixtures.push(brokenFx);
    setupRealSelfCheckEnv(brokenFx.workDir);
    const bkBroken = await runPgBackup({
      transport: "direct", pgClient: "auto", backupRoot: brokenFx.backupRoot, target: "real-sc-bad",
      schema: brokenFx.schema, engineRelease: "0.11.1", keep: 14, timeoutMs: 60_000, direct: brokenFx.direct,
    });
    const opFail = randomUUID();
    const lines: Record<string, unknown>[] = [];
    const stopObserving = observeLog((fields) => { if (fields["event"] === "database-restore") lines.push(fields); });
    await expect(runPgRestore({
      transport: "direct", pgClient: "auto", backupRoot: brokenFx.backupRoot, backupId: bkBroken.backupId,
      target: "real-sc-bad", schema: brokenFx.schema, operationId: opFail, expectedTeam: "default-seat",
      preservePendingCards: false, skipLedgerRowCarry: false, fromSafety: false,
      skipScale: true, skipSelfCheckNetwork: true, skipSelfCheckMounts: true,
      timeoutMs: 90_000, direct: brokenFx.direct,
    })).rejects.toMatchObject({ exitClass: "self-check-failed", phase: "self-check" } satisfies Partial<PgDeployError>);
    stopObserving();
    expect(readLatestOperation(brokenFx.backupRoot)).toMatchObject({ operationId: opFail, phase: "self-check", result: "failed" });
    // The final line still reports what the committed restore did, as verify-db counted it.
    const last = lines.at(-1) ?? {};
    expect(last).toMatchObject({ operationId: opFail, phase: "self-check", result: "failed", ledgerRowsNotRestored: 0 });
    for (const count of ["tableCount", "expiredPendingCards", "closedUncardedExecuting", "carriedRetiredTombstones", "carriedSpendRows", "carriedLedgerRows"]) {
      expect(typeof last[count]).toBe("number");
    }
  });
});
