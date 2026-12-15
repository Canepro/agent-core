import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PgDeployError, type BackupManifest } from "./pg-backup-receipt.ts";
import { inspectArchiveToc } from "./pg-client.ts";
import { streamRestoreAndVerify } from "./pg-restore-pipe.ts";
import { runSqlScript } from "./pg-restore-session.ts";
import { buildCaptureSql, parseCapturedState } from "./pg-restore-state.ts";
import { buildRestoreTrailerSql } from "./pg-restore-trailer.ts";
import { verifyInTransactionSentinels } from "./pg-restore-verify.ts";

const temps: string[] = [];
function makeFakeBinDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pg-state-test-"));
  chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

const EMPTY_CAPTURE_LINES = [
  "COUNT:retired=0", "COUNT:ids=0", "COUNT:standing=0", "COUNT:room_cursor=0",
  "COUNT:cursor=0", "COUNT:events=0", "COUNT:spend=0", "COUNT:ledger=0",
  'SEQ:ledger={"lastValue":"1","isCalled":false}',
  'SEQ:vote={"lastValue":"1","isCalled":false}',
];

describe("pg restore state parser, SQL trailer safety, and streaming pipeline", () => {
  it("parses all 17 nullable columns as SQL NULL, enforces count parity, and rejects malformed scalars (P2-3, R4-P3-1, Obs 2)", () => {
    const callId = randomUUID();
    const evil = "\\! id\nDROP TABLE x;";
    const evilHex = Buffer.from(evil, "utf8").toString("hex");
    const agentHex = Buffer.from("agent-1", "utf8").toString("hex");
    const stdout = [
      "COUNT:retired=1",
      `ROW:retired=${JSON.stringify({ agentIdHex: agentHex, botUserIdHex: evilHex, retiredAtUs: "1765173900123456", operationIdHex: null, releasedAtUs: null, releaseAckedAtUs: null, source: null })}`,
      "COUNT:ids=0",
      "COUNT:standing=1",
      `ROW:standing=${JSON.stringify({ standingIdHex: evilHex, withdrawnAtUs: "1765173900123456", withdrawnReason: null })}`,
      "COUNT:room_cursor=0",
      "COUNT:cursor=1",
      `ROW:cursor=${JSON.stringify({ agentIdHex: agentHex, lastSeen: "42", active: false, catchUpFloor: "100", admittedQuestionSeen: true, tokenState: null })}`,
      "COUNT:events=1",
      `ROW:events=${JSON.stringify({ agentIdHex: agentHex, eventIdHex: evilHex, claimedAtUs: "1765173900123456", replyIdHex: null, roomIdHex: null, threadIdHex: null, askedIdHex: null, askerIdHex: null })}`,
      "COUNT:spend=1",
      `ROW:spend=${JSON.stringify({ agentIdHex: agentHex, day: "2026-12-08", spentNano: "500", reservedNano: "250" })}`,
      "COUNT:ledger=1",
      `ROW:ledger=${JSON.stringify({ id: "9", atUs: "1765173900123456", callId, toolHex: agentHex, systemHex: agentHex, identityHex: agentHex, recordTypeHex: null, recordIdHex: null, outcome: "ok", status: null, excluded: 0, userIdHex: agentHex, usernameHex: evilHex, via: "asker", roomIdHex: null, threadIdHex: null, runIdHex: null, agentIdHex: agentHex, actionIdHex: null })}`,
      'SEQ:ledger={"lastValue":"9","isCalled":true}',
      'SEQ:vote={"lastValue":"1","isCalled":true}',
    ].join("\n");

    const parsed = parseCapturedState(stdout);
    expect(parsed.retired[0]?.operationIdHex).toBeNull();
    expect(parsed.withdrawnStanding[0]?.withdrawnReason).toBeNull();
    expect(parsed.cursors[0]?.tokenState).toBeNull();
    expect(parsed.spend[0]?.carriedUsed).toBe("750");
    expect(parsed.ledger[0]?.status).toBeNull();

    const sql = buildRestoreTrailerSql({
      schema: "agent_memory",
      captured: parsed,
      sequenceFloors: {
        agent_core_access_ledger_id_seq: { lastValue: "15", isCalled: true },
        agent_core_vote_revision: { lastValue: "12", isCalled: true },
      },
      preservePendingCards: false,
      skipLedgerRowCarry: false,
    });
    // Meta-command payload never appears literally in SQL; only hex-encoded.
    expect(sql).not.toContain("\\! id");
    expect(sql).toContain(`decode('${evilHex}', 'hex')`);
    // R4-P3-2: cursor upsert overwrites token_state and active with EXCLUDED values.
    expect(sql).toContain("token_state = EXCLUDED.token_state, active = EXCLUDED.active;");
    // P2-1: manifest sequenceFloors lift both setval floors above safety state.
    expect(sql).toContain(`setval('"agent_memory".agent_core_access_ledger_id_seq', 15, true)`);
    expect(sql).toContain(`setval('"agent_memory".agent_core_vote_revision', 12, true)`);
    // R4-P3-1: time-margin ledger capture query uses createdAtUtc - 15 minutes.
    expect(buildCaptureSql("agent_memory", "2026-12-08T06:00:00.000Z")).toContain("interval '15 minutes'");

    // Count mismatch fails closed.
    expect(() => parseCapturedState(stdout.replace("COUNT:retired=1", "COUNT:retired=2"))).toThrow(PgDeployError);
    // Obs 2: invalid scalar & non-boolean rejected.
    expect(() => parseCapturedState(stdout.replace('"active":false', '"active":"false"'))).toThrow(PgDeployError);
    expect(() => parseCapturedState(stdout.replace('"spentNano":"500"', '"spentNano":"-5"'))).toThrow(PgDeployError);
    expect(() => parseCapturedState(stdout.replace('"lastValue":"9"', '"lastValue":"0"'))).toThrow(PgDeployError);
  });

  it("refuses BLOB/LARGE OBJECT entries in pg_restore --list TOC (P3-4)", async () => {
    const bin = makeFakeBinDir();
    const fakeRestore = join(bin, "pg_restore");
    writeFileSync(
      fakeRestore,
      "#!/bin/sh\necho '1; 123 456 BLOB - 999 agent_core'\n",
      { mode: 0o700 },
    );
    const prevPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${bin}:${prevPath}`;
    try {
      await expect(inspectArchiveToc({ mode: "host", pullNever: false }, join(bin, "dummy.dump"))).rejects.toThrow(PgDeployError);
    } finally {
      process.env["PATH"] = prevPath;
    }
  });

  it("passes PGAPPNAME ($1), user ($2), and database ($3) positionally into kubectl exec sh -euc (P3-1, P3-2)", async () => {
    const bin = makeFakeBinDir();
    const captureFile = join(bin, "captured-args.txt");
    const fakeKubectl = join(bin, "kubectl");
    writeFileSync(
      fakeKubectl,
      `#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "_" ]; do shift; done\nshift\nprintf '%s|%s|%s' "$1" "$2" "$3" > "${captureFile}"\necho "ok"\n`,
      { mode: 0o700 },
    );
    const prevPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${bin}:${prevPath}`;
    try {
      const opId = randomUUID();
      const expectedApp = `agent-core:restore:${opId}`;
      await runSqlScript(
        { transport: "kubectl-exec", kubectl: { namespace: "ns", pod: "pg-0", database: "db_name", user: "db_user" }, timeoutMs: 10_000 },
        expectedApp,
        "SELECT 1;",
        "preflight",
      );
      expect(readFileSync(captureFile, "utf8")).toBe(`${expectedApp}|db_user|db_name`);
    } finally {
      process.env["PATH"] = prevPath;
    }
  });

  it("enforces monotonic >= sequence floor and rejects below-floor sequences in verify-db (P2-1, Obs 1)", () => {
    const manifest: BackupManifest = {
      formatVersion: 1, backupId: "20261208T060000Z-a1b2c3d4", createdAtUtc: "2026-12-08T06:00:00.000Z",
      targetLabel: "test", schema: "agent_memory", schemaTag: "00000000", engineRelease: "0.11.1",
      postgresImageDigest: "sha256:0", postgresServerVersion: "18.6", bytes: 1, sha256: "a".repeat(64),
      tableCount: 0, tableRows: {}, schemaCatalogueSha256: "abc",
      sequences: {
        agent_core_access_ledger_id_seq: { lastValue: "5", isCalled: true },
        agent_core_vote_revision: { lastValue: "4", isCalled: true },
      },
    };
    const captured = parseCapturedState(EMPTY_CAPTURE_LINES.join("\n"));
    const makeLines = (ledger: string, vote: string, ledgerCalled = true): string[] => [
      "EXPIRED_PENDING=0", "CLOSED_UNCARDED=0", "CARRIED_RETIRED=0", "CARRIED_STANDING=0",
      "ADDED_ROOM_CURSORS=0", "ADDED_CURSOR_ROWS=0", "CARRIED_EVENTS=0", "ADDED_SPEND_ROWS=0",
      "CARRIED_LEDGER=0", "SKIPPED_LEDGER=2", "VERIFY_ROWS={}",
      `VERIFY_SEQ=${JSON.stringify({ ledger: { lastValue: ledger, isCalled: ledgerCalled }, vote: { lastValue: vote, isCalled: true } })}`,
      "VERIFY_CAT=abc", "VERIFY_TEAM=",
    ];
    // At floor or above floor passes, and SKIPPED_LEDGER parses cleanly.
    const atFloor = verifyInTransactionSentinels({ lines: makeLines("5", "4"), manifest, captured });
    expect(atFloor.counts.ledgerRowsNotRestored).toBe(2);
    expect(verifyInTransactionSentinels({ lines: makeLines("7", "6"), manifest, captured }).sequences.agent_core_vote_revision.lastValue).toBe("6");
    // Below floor or isCalled=false fails closed with verify-db-failed.
    expect(() => verifyInTransactionSentinels({ lines: makeLines("4", "4"), manifest, captured })).toThrow(PgDeployError);
    expect(() => verifyInTransactionSentinels({ lines: makeLines("5", "3"), manifest, captured })).toThrow(PgDeployError);
    expect(() => verifyInTransactionSentinels({ lines: makeLines("5", "4", false), manifest, captured })).toThrow(PgDeployError);
  });

  it("waits for slow-draining pg_restore EOF+close before COMMIT and classifies byte-0/mid-COPY abort cleanly before commitSent (P2-6, P3-4, R2-P1-3)", async () => {
    const bin = makeFakeBinDir();
    const psqlLog = join(bin, "psql-stdin.log");
    const fakePsql = join(bin, "psql");
    const fakeRestore = join(bin, "pg_restore");

    writeFileSync(
      fakePsql,
      `#!/usr/bin/env node
const fs = require("node:fs");
const out = fs.createWriteStream(${JSON.stringify(psqlLog)});
let buf = "";
process.stdin.on("data", (c) => {
  out.write(c);
  buf += c.toString("utf8");
  if (buf.includes("VERIFY_DB_READY=1") && !buf.includes("__SENT__")) {
    buf += "__SENT__";
    process.stdout.write([
      "EXPIRED_PENDING=0", "CLOSED_UNCARDED=0", "CARRIED_RETIRED=0", "CARRIED_STANDING=0",
      "ADDED_ROOM_CURSORS=0", "ADDED_CURSOR_ROWS=0", "CARRIED_EVENTS=0", "ADDED_SPEND_ROWS=0", "CARRIED_LEDGER=0",
      'VERIFY_ROWS={}', 'VERIFY_SEQ={"ledger":{"lastValue":"1","isCalled":false},"vote":{"lastValue":"1","isCalled":false}}',
      "VERIFY_CAT=abc", "VERIFY_TEAM=", "VERIFY_DB_READY=1", "",
    ].join("\\n"));
  }
});
process.stdin.on("end", () => { out.end(() => process.exit(0)); });
`,
      { mode: 0o700 },
    );

    // Slow-draining pg_restore emitting multiple chunks with delay before close.
    writeFileSync(
      fakeRestore,
      `#!/usr/bin/env node
let i = 0;
const iv = setInterval(() => {
  process.stdout.write("-- chunk " + i + "\\n" + "x".repeat(4096) + "\\n");
  i += 1;
  if (i === 5) { clearInterval(iv); process.stdout.write("-- FINAL-RESTORE-MARKER\\n"); }
}, 15);
`,
      { mode: 0o700 },
    );

    const prevPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${bin}:${prevPath}`;
    const manifest: BackupManifest = {
      formatVersion: 1, backupId: "20261208T060000Z-a1b2c3d4", createdAtUtc: "2026-12-08T06:00:00.000Z",
      targetLabel: "test", schema: "agent_memory", schemaTag: "00000000", engineRelease: "0.11.1",
      postgresImageDigest: "sha256:0", postgresServerVersion: "18.6", bytes: 1, sha256: "a".repeat(64),
      tableCount: 0, tableRows: {}, schemaCatalogueSha256: "abc",
      sequences: { agent_core_access_ledger_id_seq: { lastValue: "1", isCalled: false }, agent_core_vote_revision: { lastValue: "1", isCalled: false } },
    };
    const captured = parseCapturedState(EMPTY_CAPTURE_LINES.join("\n"));
    let commitCalled = false;
    try {
      await streamRestoreAndVerify({
        transport: "direct", clientInfo: { mode: "host", pullNever: false },
        direct: { host: "127.0.0.1", port: 5432, database: "d", user: "u", passwordFile: "/x" }, pgpassPath: "/p",
        schema: "agent_memory", operationId: randomUUID(), lockKey: "12345", restoreStrategy: "drop-schema",
        dropSql: 'DROP SCHEMA IF EXISTS "agent_memory" CASCADE;', dumpPath: join(bin, "a.dump"),
        manifest, captured, preservePendingCards: false, skipLedgerRowCarry: false,
        fence: { pid: 1, appName: "a", alive: () => true, release: async () => undefined, forceKill: () => undefined },
        timeoutMs: 15_000, beforeCommit: () => { commitCalled = true; },
      });
      const fed = readFileSync(psqlLog, "utf8");
      expect(commitCalled).toBe(true);
      expect(fed.indexOf("-- FINAL-RESTORE-MARKER")).toBeGreaterThan(-1);
      expect(fed.indexOf("-- FINAL-RESTORE-MARKER")).toBeLessThan(fed.indexOf("COMMIT;\n\\q\n"));

      // Byte-0 pg_restore abort must NEVER send COMMIT or call beforeCommit.
      writeFileSync(fakeRestore, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      commitCalled = false;
      await expect(streamRestoreAndVerify({
        transport: "direct", clientInfo: { mode: "host", pullNever: false },
        direct: { host: "127.0.0.1", port: 5432, database: "d", user: "u", passwordFile: "/x" }, pgpassPath: "/p",
        schema: "agent_memory", operationId: randomUUID(), lockKey: "12345", restoreStrategy: "drop-schema",
        dropSql: 'DROP SCHEMA IF EXISTS "agent_memory" CASCADE;', dumpPath: join(bin, "a.dump"),
        manifest, captured, preservePendingCards: false, skipLedgerRowCarry: false,
        fence: { pid: 1, appName: "a", alive: () => true, release: async () => undefined, forceKill: () => undefined },
        timeoutMs: 15_000, beforeCommit: () => { commitCalled = true; },
      })).rejects.toThrow(PgDeployError);
      expect(commitCalled).toBe(false);
      expect(readFileSync(psqlLog, "utf8")).not.toContain("COMMIT;");
    } finally {
      process.env["PATH"] = prevPath;
    }
  });

  it("parses token_agent_taint rows and rejects unknown scope kinds or count mismatches (ADR 0083)", () => {
    const agentHex = Buffer.from("rc-github", "utf8").toString("hex");
    const scopeHex = Buffer.from("roomkey/threadkey", "utf8").toString("hex");
    const srcHex = Buffer.from("github", "utf8").toString("hex");
    const stdout = [
      ...EMPTY_CAPTURE_LINES,
      "COUNT:taint=1",
      `ROW:taint=${JSON.stringify({ scopeKind: "thread-files", agentIdHex: agentHex, scopeIdHex: scopeHex, sourcesHex: [srcHex], personal: true, updatedAtUs: "1765173900123456" })}`,
    ].join("\n");
    const parsed = parseCapturedState(stdout);
    expect(parsed.taint).toEqual([{
      scopeKind: "thread-files", agentIdHex: agentHex, scopeIdHex: scopeHex, sourcesHex: [srcHex], personal: true, updatedAtUs: "1765173900123456",
    }]);
    // Unknown scopeKind and count mismatches fail closed.
    expect(() => parseCapturedState(stdout.replace('"thread-files"', '"bogus-kind"'))).toThrow(PgDeployError);
    expect(() => parseCapturedState(stdout.replace("COUNT:taint=1", "COUNT:taint=2"))).toThrow(PgDeployError);
  });
});
