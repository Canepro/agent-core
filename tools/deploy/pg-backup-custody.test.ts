import type * as FileSystem from "node:fs";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acquireBackupLock,
  assertBackupRoot,
  assertSafeAncestors,
  assertSealedBundleDir,
  preparePgpass,
  readSealedSecretFile,
  sweepStaleDirs,
} from "./pg-backup-custody.ts";
import {
  assertBackupId,
  assertSafetyBackupId,
  assertSchemaName,
  assertTargetLabel,
  assertUuid,
  PgDeployError,
} from "./pg-backup-receipt.ts";
import { parseBackupArgs } from "./pg-backup.ts";
import { buildDirectToolCmd, buildKubectlExecCmd, sanitizedChildEnv, spawnBounded } from "./pg-client.ts";
import { assertNoUnresolvedOperation, readLatestOperation, writeOperationGeneration } from "./pg-operations.ts";
import { runKubectlSnapshotBackup } from "./pg-backup-snapshot.ts";
import { parseRestoreArgs } from "./pg-restore-args.ts";

const fstatOwner = vi.hoisted(() => ({
  uid: undefined as number | undefined,
  gid: undefined as number | undefined,
  growAfterFstat: undefined as string | undefined,
  lstatUidFor: undefined as { readonly path: string; readonly uid: number } | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof FileSystem>();
  return {
    ...real,
    fstatSync: (fd: number) => {
      const stat = real.fstatSync(fd);
      if (fstatOwner.uid !== undefined) stat.uid = fstatOwner.uid;
      if (fstatOwner.gid !== undefined) stat.gid = fstatOwner.gid;
      // Simulates the file's owner appending after the size check.
      if (fstatOwner.growAfterFstat !== undefined) real.appendFileSync(fstatOwner.growAfterFstat, "x".repeat(8192));
      return stat;
    },
    lstatSync: (path: string) => {
      const stat = real.lstatSync(path);
      if (fstatOwner.lstatUidFor?.path === path) stat.uid = fstatOwner.lstatUidFor.uid;
      return stat;
    },
  };
});

const temps: string[] = [];
function makeSafeRoot(): string {
  const base = mkdtempSync(join(tmpdir(), "pg-custody-"));
  chmodSync(base, 0o700);
  temps.push(base);
  const root = join(base, "backups");
  mkdirSync(root, { mode: 0o700 });
  return root;
}

/** Runs the kubectl-transport backup against a fake `kubectl` on PATH whose shell body is `script`. */
async function backupWithFakeKubectl(script: readonly string[], timeoutMs: number): ReturnType<typeof runKubectlSnapshotBackup> {
  const root = makeSafeRoot();
  const bin = join(root, "..", "bin");
  mkdirSync(bin, { mode: 0o700 });
  writeFileSync(join(bin, "kubectl"), ["#!/bin/sh", ...script, ""].join("\n"), { mode: 0o700 });
  const prevPath = process.env["PATH"] ?? "";
  process.env["PATH"] = `${bin}:${prevPath}`;
  try {
    return await runKubectlSnapshotBackup({
      kubectl: { namespace: "ns", pod: "pg-0", database: "agent", user: "agent" },
      backupRoot: root, schema: "agent_memory", appName: "agent-core:backup:test",
      dumpPath: join(root, "test.dump"), timeoutMs,
    });
  } finally {
    process.env["PATH"] = prevPath;
  }
}

afterEach(() => {
  fstatOwner.uid = undefined;
  fstatOwner.gid = undefined;
  fstatOwner.growAfterFstat = undefined;
  fstatOwner.lstatUidFor = undefined;
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("pg backup custody, locking, and identifier hygiene", () => {
  it("refuses path traversal and malformed identifiers plus unsafe kubectl/host/user/database CLI flags (P3-2, P3-6)", () => {
    expect(() => assertUuid("../etc/passwd")).toThrow(PgDeployError);
    expect(() => assertUuid("9F2A1D80-6B4E-4C11-9A22-4D3E2F1A8C01")).toThrow(PgDeployError);
    expect(() => assertBackupId("../20261208T060000Z-a1b2c3d4")).toThrow(PgDeployError);
    expect(() => assertSafetyBackupId("safety-short")).toThrow(PgDeployError);
    expect(() => assertTargetLabel("host.example.com")).toThrow(PgDeployError);
    expect(() => assertSchemaName("agent_memory; DROP")).toThrow(PgDeployError);
    const id = randomUUID();
    expect(assertUuid(id)).toBe(id);
    expect(assertBackupId("20261208T060000Z-a1b2c3d4")).toBe("20261208T060000Z-a1b2c3d4");
    expect(assertSafetyBackupId(`safety-${id}`)).toBe(`safety-${id}`);

    // P3-2: reject leading-dash flags and shell-injection characters in user/database/namespace/pod/host.
    const baseK = ["--transport=kubectl-exec", "--backup-root=/tmp/b", "--target=t", "--namespace=ns"];
    expect(() => parseBackupArgs([...baseK, "--pod=--token=evil"])).toThrow(PgDeployError);
    expect(() => parseBackupArgs([...baseK, "--user=u\";id"])).toThrow(PgDeployError);
    expect(() => parseBackupArgs([...baseK, "--database=db;drop"])).toThrow(PgDeployError);
    expect(() => parseRestoreArgs([
      "--transport=kubectl-exec", "--backup-root=/tmp/b", "--backup-id=20261208T060000Z-a1b2c3d4",
      "--target=t", "--namespace=-evil",
    ])).toThrow(PgDeployError);
    expect(() => parseRestoreArgs([
      "--transport=direct", "--backup-root=/tmp/b", "--backup-id=20261208T060000Z-a1b2c3d4",
      "--target=t", "--password-file=/tmp/pw", "--host=-bad",
    ])).toThrow(PgDeployError);
  });

  it("refuses symlinked or loose backup-root, symlinked bundle dirs, and group-writable ancestors (P2-5, P3-3)", () => {
    const root = makeSafeRoot();
    expect(assertBackupRoot(root)).toBe(root);

    const loose = join(root, "..", "loose-root");
    mkdirSync(loose, { mode: 0o750 });
    chmodSync(loose, 0o750);
    expect(() => assertBackupRoot(loose)).toThrow(PgDeployError);

    const link = join(root, "..", "link-root");
    symlinkSync(root, link);
    expect(() => assertBackupRoot(link)).toThrow(PgDeployError);

    // P3-3: bundle dir must be non-symlink mode 0700.
    const realBundle = join(root, "20261208T060000Z-a1b2c3d4");
    mkdirSync(realBundle, { mode: 0o700 });
    expect(() => { assertSealedBundleDir(realBundle); }).not.toThrow();
    const symBundle = join(root, "20261208T060000Z-deadbeef");
    symlinkSync(realBundle, symBundle);
    expect(() => { assertSealedBundleDir(symBundle); }).toThrow(PgDeployError);

    const badParent = join(root, "..", "gw-parent");
    mkdirSync(badParent, { mode: 0o770 });
    chmodSync(badParent, 0o770);
    const child = join(badParent, "nested");
    mkdirSync(child, { mode: 0o700 });
    expect(() => assertSafeAncestors(child)).toThrow(PgDeployError);
  });

  it("admits direct 0600 and Kubelet ..data 0440 root:egid projections while refusing unsafe modes and symlinks (P2-2)", () => {
    const root = makeSafeRoot();
    const egid = process.getegid?.() ?? 1000;
    const directPw = join(root, "..", "runtime_password");
    writeFileSync(directPw, "secret-direct-0600\n", { mode: 0o600 });
    chmodSync(directPw, 0o600);
    expect(readSealedSecretFile(directPw).trim()).toBe("secret-direct-0600");

    // Simulated Kubelet Secret volume projection: runtime_password -> ..data/runtime_password -> ..<ts>/runtime_password
    const secRoot = join(root, "..", "kube-secrets");
    const stamp = "..2026_12_08_12_00_00.000000001";
    mkdirSync(join(secRoot, stamp), { recursive: true, mode: 0o750 });
    chmodSync(secRoot, 0o750);
    chmodSync(join(secRoot, stamp), 0o750);
    const targetFile = join(secRoot, stamp, "runtime_password");
    writeFileSync(targetFile, "secret-kubelet-0440\n", { mode: 0o440 });
    chmodSync(targetFile, 0o440);
    symlinkSync(stamp, join(secRoot, "..data"));
    const projectedLink = join(secRoot, "runtime_password");
    symlinkSync(join("..data", "runtime_password"), projectedLink);

    // Kubelet root:<egid> 0440 passes; wrong gid, 0460, 0444, 0450, 0640, and non-root owner fail closed.
    fstatOwner.uid = 0;
    fstatOwner.gid = egid;
    expect(readSealedSecretFile(projectedLink).trim()).toBe("secret-kubelet-0440");

    fstatOwner.gid = egid + 1;
    expect(() => readSealedSecretFile(projectedLink)).toThrow(PgDeployError);

    fstatOwner.gid = egid;
    for (const badMode of [0o460, 0o444, 0o450, 0o404, 0o640]) {
      chmodSync(targetFile, badMode);
      expect(() => readSealedSecretFile(projectedLink)).toThrow(PgDeployError);
    }
    chmodSync(targetFile, 0o440);
    fstatOwner.uid = undefined;
    fstatOwner.gid = undefined;
    // User-owned 0440 / 0640 refused; user-owned 0400 passes.
    expect(() => readSealedSecretFile(projectedLink)).toThrow(PgDeployError);
    chmodSync(targetFile, 0o400);
    expect(readSealedSecretFile(projectedLink).trim()).toBe("secret-kubelet-0440");

    // Multi-hop symlink, non-..data subdir symlink, and escape symlink all refused.
    const escapeLink = join(secRoot, "escape_pw");
    symlinkSync(directPw, escapeLink);
    expect(() => readSealedSecretFile(escapeLink)).toThrow(PgDeployError);

    const subDir = join(secRoot, "sub");
    mkdirSync(subDir, { mode: 0o700 });
    writeFileSync(join(subDir, "sub_pw"), "x\n", { mode: 0o600 });
    symlinkSync(join("sub", "sub_pw"), join(secRoot, "sub_pw"));
    expect(() => readSealedSecretFile(join(secRoot, "sub_pw"))).toThrow(PgDeployError);

    const multiRoot = join(root, "..", "multi-hop");
    mkdirSync(join(multiRoot, stamp), { recursive: true, mode: 0o700 });
    writeFileSync(join(multiRoot, stamp, "hop_pw"), "x\n", { mode: 0o400 });
    symlinkSync(stamp, join(multiRoot, "..hop1"));
    symlinkSync("..hop1", join(multiRoot, "..data"));
    symlinkSync(join("..data", "hop_pw"), join(multiRoot, "hop_pw"));
    expect(() => readSealedSecretFile(join(multiRoot, "hop_pw"))).toThrow(PgDeployError);
  });

  // Docker Compose layout: the engine's uid owns secrets/db_password 0600 and the operator runs the tool as root.
  it.skipIf(process.getuid?.() === 0)("lets root read another user's owner-only secret in place, never a loose or swapped one", () => {
    const base = join(realpathSync(makeSafeRoot()), "..");
    const engineDir = join(base, "engine-root", "secrets");
    mkdirSync(engineDir, { recursive: true, mode: 0o700 });
    const pw = join(engineDir, "db_password");
    writeFileSync(pw, "secret-compose-0600\n", { mode: 0o600 });
    chmodSync(pw, 0o600);
    const asRoot = vi.spyOn(process, "getuid").mockReturnValue(0);
    try {
      expect(readSealedSecretFile(pw).trim()).toBe("secret-compose-0600");
      chmodSync(pw, 0o640);
      expect(() => readSealedSecretFile(pw)).toThrow(PgDeployError);
      chmodSync(pw, 0o600);
      fstatOwner.uid = 0;
      expect(() => readSealedSecretFile(pw)).toThrow(PgDeployError);
      fstatOwner.uid = 4242;
      expect(() => readSealedSecretFile(pw)).toThrow(PgDeployError);
      fstatOwner.uid = undefined;
      // A folder on the path owned by a third account.
      fstatOwner.lstatUidFor = { path: realpathSync(engineDir), uid: 4242 };
      expect(() => readSealedSecretFile(pw)).toThrow(PgDeployError);
      fstatOwner.lstatUidFor = undefined;
      // A symlinked folder on the typed path: the owner would be chosen through the link.
      symlinkSync(join(base, "engine-root"), join(base, "engine-link"));
      expect(() => readSealedSecretFile(join(base, "engine-link", "secrets", "db_password"))).toThrow(PgDeployError);
      // The owner grows the file after the size check: the read stops one byte past the limit and refuses.
      fstatOwner.growAfterFstat = pw;
      expect(() => readSealedSecretFile(pw)).toThrow(PgDeployError);
    } finally {
      asRoot.mockRestore();
    }
  });

  it("preserves single-fd SQLite kernel lock across contention and releases cleanly (P2-5)", () => {
    const root = makeSafeRoot();
    const lock = acquireBackupLock(root);
    try {
      expect(() => acquireBackupLock(root)).toThrow(PgDeployError);
      try { acquireBackupLock(root); } catch (err) {
        expect(err).toBeInstanceOf(PgDeployError);
        expect((err as PgDeployError).exitClass).toBe("lock-busy");
      }
    } finally { lock.release(); }
    const second = acquireBackupLock(root);
    second.release();
  });

  it("isolates ephemeral pgpass in .cred-<uuid>/, sweeps stale dirs, and unlinks on process exit (P2-4, P3-1, R4-P3-3)", async () => {
    const root = makeSafeRoot();
    const pwFile = join(root, "..", "runtime.pw");
    writeFileSync(pwFile, "secret-test-password-1234\n", { mode: 0o600 });
    chmodSync(pwFile, 0o600);

    const pgpass = preparePgpass(root, pwFile, { host: "127.0.0.1", port: 5432, database: "agent", user: "agent" });
    expect(pgpass.credDir).toContain(".cred-");
    expect(pgpass.pgpassPath.startsWith(pgpass.credDir)).toBe(true);
    pgpass.cleanup();
    expect(readdirSync(root).filter((n) => n.startsWith(".cred-"))).toHaveLength(0);

    chmodSync(pwFile, 0o640);
    expect(() => preparePgpass(root, pwFile, { host: "127.0.0.1", port: 5432, database: "agent", user: "agent" })).toThrow(PgDeployError);
    chmodSync(pwFile, 0o600);

    // P3-1: child exiting via process.exit (as signal handler does) unlinks .cred-<uuid> via exit listener.
    const custodyModule = resolve(import.meta.dirname, "pg-backup-custody.ts");
    const sub = await spawnBounded(
      process.execPath,
      ["-e", `import(${JSON.stringify(custodyModule)}).then((m) => { m.preparePgpass(${JSON.stringify(root)}, ${JSON.stringify(pwFile)}, { host: "127.0.0.1", port: 5432, database: "agent", user: "agent" }); process.exit(1); });`],
      { timeoutMs: 15_000 },
    );
    expect(sub.code).toBe(1);
    expect(readdirSync(root).filter((n) => n.startsWith(".cred-"))).toEqual([]);

    mkdirSync(join(root, ".tmp-stale"), { mode: 0o700 });
    mkdirSync(join(root, ".cred-stale"), { mode: 0o700 });
    expect(sweepStaleDirs(root)).toBe(2);
    expect(readdirSync(root)).toEqual([]);
  });

  it("builds PGPASSFILE-only Docker commands and positional-arg KUBECONFIG-only kubectl commands (P2-4, P3-1, P3-2, P3-7)", () => {
    const prev = process.env["PGPASSWORD"];
    process.env["PGPASSWORD"] = "leaked-env-secret";
    try {
      const cleanEnv = sanitizedChildEnv({ PGAPPNAME: "agent-core:test", AGENT_CORE_DATABASE_URL: undefined });
      expect(cleanEnv["PGPASSWORD"]).toBeUndefined();
      expect(cleanEnv["AGENT_CORE_DATABASE_URL"]).toBeUndefined();
      expect(cleanEnv["PGAPPNAME"]).toBe("agent-core:test");
    } finally {
      if (prev === undefined) delete process.env["PGPASSWORD"];
      else process.env["PGPASSWORD"] = prev;
    }

    const dockerRestore = buildDirectToolCmd(
      { mode: "docker", pullNever: true }, "pg_restore", ["--list", "/work/schema.dump"],
      { network: "none", readOnlyMounts: [{ hostPath: "/safe/schema.dump", containerPath: "/work/schema.dump" }] },
    );
    expect(dockerRestore.command).toBe("docker");
    expect(dockerRestore.args).toContain("--pull=never");
    expect(dockerRestore.args).toContain("--network=none");
    expect(dockerRestore.args.join(" ")).not.toContain("PGPASSWORD");

    const opId = randomUUID();
    const kCmd = buildKubectlExecCmd(
      { namespace: "support-staging", pod: "agent-core-engine-postgres-0", database: "agent_core", user: "agent_core" },
      `agent-core:restore:${opId}`,
      'exec psql -h 127.0.0.1 -XqtA -v ON_ERROR_STOP=1 -U "$2" -d "$3"',
    );
    expect(kCmd.command).toBe("kubectl");
    expect(kCmd.args).not.toContain("--token");
    expect(kCmd.args).not.toContain("--password");
    expect(kCmd.args.slice(-4)).toEqual(["_", `agent-core:restore:${opId}`, "agent_core", "agent_core"]);
  });

  it("blocks unresolved unknown/failed generations and emits closed-enum receipts on CLI failure (P1-1, P3-7, R4-P3-6)", async () => {
    const root = makeSafeRoot();
    const op1 = randomUUID();
    writeOperationGeneration(root, {
      operationId: op1, phase: "restore", result: "unknown", exitClass: "unknown", backupId: "20261208T060000Z-a1b2c3d4",
    });
    expect(readLatestOperation(root)?.generation).toBe(1);
    expect(() => { assertNoUnresolvedOperation(root); }).toThrow(PgDeployError);
    expect(() => { assertNoUnresolvedOperation(root, op1); }).not.toThrow();

    const op2 = randomUUID();
    writeOperationGeneration(root, {
      operationId: op2, phase: "self-check", result: "failed", exitClass: "self-check-failed", backupId: "20261208T060000Z-a1b2c3d4",
    });
    expect(() => { assertNoUnresolvedOperation(root, op2); }).toThrow(PgDeployError);
    expect(() => { assertNoUnresolvedOperation(root, undefined, op2); }).not.toThrow();

    const script = resolve(import.meta.dirname, "pg-backup.ts");
    const secret = "super-secret-password-value-99999";
    const res = await spawnBounded(
      process.execPath, [script, `--target=bad.target.${secret}`], { env: { PGPASSWORD: secret }, timeoutMs: 15_000 },
    );
    expect(res.code).toBe(2);
    expect(res.stdout).not.toContain(secret);
    expect(JSON.parse(res.stdout.trim())).toMatchObject({ event: "database-backup", exitClass: "usage", result: "refused" });
  });

  it("emits a refused preflight receipt when the backup root is unsafe or its lock is held (O-1)", async () => {
    const loose = join(makeSafeRoot(), "..", "loose-root");
    mkdirSync(loose, { mode: 0o750 });
    chmodSync(loose, 0o750);
    const held = makeSafeRoot();
    const lock = acquireBackupLock(held);
    try {
      for (const [root, exitClass] of [[loose, "unsafe-path"], [held, "lock-busy"]] as const) {
        const common = [`--backup-root=${root}`, "--target=t", "--password-file=/nonexistent/pw"];
        for (const [tool, extra, event] of [
          ["pg-backup.ts", [], "database-backup"],
          ["pg-restore.ts", ["--backup-id=20261208T060000Z-a1b2c3d4"], "database-restore"],
        ] as const) {
          const res = await spawnBounded(process.execPath, [resolve(import.meta.dirname, tool), ...common, ...extra], { env: {}, timeoutMs: 15_000 });
          expect(res.code).toBe(1);
          expect(JSON.parse(res.stdout.trim())).toMatchObject({ event, phase: "preflight", result: "refused", exitClass });
        }
      }
    } finally { lock.release(); }
  });

  it("reads every kubectl psql reply when several arrive in one stdout chunk or one line spans chunks", async () => {
    const seq = '{"ledger":{"lastValue":"5","isCalled":true},"vote":{"lastValue":"1","isCalled":false}}';
    await expect(backupWithFakeKubectl([
      `case "$*" in *"exec pg_dump"*) printf 'PGDMP'; exit 0;; esac`,
      `printf 'SNAP=00000003-0000001B-1\\nINFO={"dbSize":"0","ver":"18.6"}\\n'`,
      `while IFS= read -r l; do [ "$l" = '\\q' ] && break; done`,
      `printf 'ROWS={"t":2}\\nCAT=plain\\nSEQ=${seq}\\nCAT=re'`,
      "sleep 0.2",
      `printf 'parsed\\nCAT=plain\\n'`,
    ], 5_000)).resolves.toEqual({
      dbSizeBytes: 0, serverVersion: "18.6", tableRows: { t: 2 }, schemaCatalogueSha256: "reparsed",
      sequences: {
        agent_core_access_ledger_id_seq: { lastValue: "5", isCalled: true },
        agent_core_vote_revision: { lastValue: "1", isCalled: false },
      },
    });
  });

  it("reports a kubectl psql session that closed during pg_dump at the next read, not as a timeout", async () => {
    const started = Date.now();
    const err: unknown = await backupWithFakeKubectl([
      `case "$*" in *"exec pg_dump"*) sleep 0.3; printf 'PGDMP'; exit 0;; esac`,
      `printf 'SNAP=00000003-0000001B-1\\nINFO={"dbSize":"0","ver":"18.6"}\\n'`,
      "echo 'command terminated with exit code 137' >&2",
      "exit 1",
    ], 3_000).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "PgDeployError", exitClass: "pg-tool-error", phase: "dump" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not report a kubectl transport failure whose text holds 57014 as a timeout", async () => {
    const err: unknown = await backupWithFakeKubectl([
      "echo 'read tcp 10.0.0.5:57014->10.0.0.9:443: read: connection reset by peer' >&2",
      "exit 1",
    ], 3_000).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "PgDeployError", phase: "dump" });
    expect((err as { exitClass?: string }).exitClass).not.toBe("timeout");
  });
});
