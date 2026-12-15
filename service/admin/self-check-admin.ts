import type { Config } from "../config.ts";
import { slotFingerprint } from "../consumers/admin-secret.ts";
import { sameFingerprint, type SecretSource } from "../consumers/connector.ts";
import { fingerprintKeyFor } from "../connectors/registry.ts";
import { type CheckResult, connectWithRetry, schemaTagOf, type SelfCheckMode } from "../token-agent/self-check-db.ts";
import { insideDir } from "../token-agent/self-check-preflight.ts";
import { earlierKey, liveValue, readEffectiveAdminState } from "./bootstrap.ts";
import { type AdminKeys, adminKeys, adminMode } from "./secrets.ts";
import { narrowAdminChecks } from "./store.ts";

// The release self-check's admin step (ADR 0077, ADR 0079): reads the stored admin state in a read-only session
// with no lock and no write, before the new engine starts. Every sealed credential must open under the mounted KEK
// and every host reference must read (a failure after a restore stops the scale-up), and a fingerprint key that
// differs from the recorded one is shown, since the engine's start will adopt it and withdraw the standing approvals
// of any credential it cannot verify. A readable host reference whose value fails its stored fingerprint, under the
// recorded key when it is still held, counts as mismatched; the counts always carry `fingerprintKeyChanged` and
// `mismatched`, whichever reason leads. Skipping mounts skips only the workspace and claimed-token volumes: the step
// still runs on the key files and secret folder, unless its only key is a `<registry>.key` on one of those volumes.

export interface AdminCheckOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly database: Config["database"];
  readonly schema: string;
  readonly mode: SelfCheckMode;
  readonly registryFile: string | undefined;
  /** Where host references resolve, as the engine's start reads them. */
  readonly secrets: SecretSource;
  readonly skipMounts: boolean;
  /** The workspace and claimed-token volumes, which `skipMounts` leaves unread. */
  readonly mountDirs: readonly (string | undefined)[];
  readonly deadlineAt: number;
}

/** Whether the only fingerprint key is `<registry>.key` on a volume this run does not mount. */
function keyOnSkippedMount(options: AdminCheckOptions): boolean {
  const { env, registryFile } = options;
  if (!options.skipMounts || registryFile === undefined || registryFile === "") return false;
  if ((env["TOKEN_AGENT_ADMIN_KEK_FILE"] ?? "") !== "" || (env["TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE"] ?? "") !== "") return false;
  return options.mountDirs.some((dir) => dir !== undefined && dir !== "" && insideDir(dir, fingerprintKeyFor(registryFile)));
}

export async function checkAdminState(options: AdminCheckOptions): Promise<CheckResult> {
  const startedAt = Date.now();
  const done = (status: CheckResult["status"], reason?: string, counts?: Record<string, number>): CheckResult => ({
    name: "admin-state", status, durationMs: Date.now() - startedAt,
    ...(reason === undefined ? {} : { reason }),
    ...(counts === undefined ? {} : { counts }),
  });
  let keys: AdminKeys | undefined;
  try {
    if (adminMode(options.env) === "file-only") return done("skipped", "not-configured");
    if (keyOnSkippedMount(options)) return done("skipped", "skip-mounts");
    keys = adminKeys(options.env, options.registryFile);
  } catch { return done("fail", "admin-keys-unavailable"); }
  if (keys === undefined) return done("skipped", "not-configured");
  const held = keys;
  const opened = await connectWithRetry(options, schemaTagOf(options.schema));
  if ("error" in opened) return done("fail", "db-unreachable");
  try {
    const state = await readEffectiveAdminState(opened.client, options.schema);
    if (!state.present) return done("ok", undefined, { adminTables: 0 });
    // Start-up widens the admin checks for agent documents and their tokens; a restored schema without them is drift.
    const narrowChecks = (await narrowAdminChecks(opened.client, options.schema)).length;
    const agentTokens = options.env["TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR"] === "" ? undefined : options.env["TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR"];
    const fingerprintKeyChanged = state.record !== undefined && state.record.keyDigest !== held.fingerprint.digest ? 1 : 0;
    const verifyKey = fingerprintKeyChanged === 1 ? earlierKey(state.record, held) : held.fingerprint;
    let [sealedSecrets, unopened, unreadable, mismatched] = [0, 0, 0, 0];
    for (const row of state.secrets) {
      if (row.custodyMode === "sealed-db") {
        sealedSecrets += 1;
        if (liveValue(row, held, options.schema, {}) === undefined) unopened += 1;
        continue;
      }
      const value = liveValue(row, held, options.schema, options.secrets, agentTokens);
      if (value === undefined) unreadable += 1;
      else if (verifyKey !== undefined && !sameFingerprint(slotFingerprint(verifyKey.key, row, value), row.fingerprint)) mismatched += 1;
    }
    const counts = { adminEntries: state.entries, sealedSecrets, hostRefSecrets: state.secrets.length - sealedSecrets, unopened, unreadable, mismatched, fingerprintKeyChanged, narrowChecks };
    if (narrowChecks > 0 && options.mode === "post-restore") return done("fail", "schema-drift", counts);
    if (unopened + unreadable > 0) return done(options.mode === "post-restore" ? "fail" : "degraded", "admin-secret-unreadable", counts);
    if (mismatched > 0) return done("degraded", "admin-secret-fingerprint-mismatch", counts);
    if (fingerprintKeyChanged > 0) return done("degraded", "admin-fingerprint-key-changed", counts);
    return done("ok", undefined, counts);
  } catch {
    return done("fail", "db-query-failed");
  } finally {
    await opened.client.end().catch(() => undefined);
  }
}
