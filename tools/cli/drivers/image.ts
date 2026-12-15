// The CLI inside the released image (ADR 0033): it acts on the service
// beside it, has no target list, and cannot change the deployment that runs
// it. The Dockerfile sets AGENT_CORE_CLI_IMAGE=1. The service is at
// AGENT_CORE_SERVICE_URL when set, else on this container's own port. From a
// one-off container on a shared network, name the service by a name only its
// project registers there, such as http://support-agent-api:8080, never api (#96).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PostgresStore as Store } from "@mastra/pg";
import { databaseSettings, qualifiedModel, singleRouteModel } from "../../../service/config.ts";
import { modelRoutesSource, parseModelRoutes, routesUsageSettings } from "../../../service/model-catalogue.ts";
import { operatorMaxModelRoutes } from "../../../service/token-agent/places.ts";
import { usageSettings } from "../../../service/usage-config.ts";
import { signedHeaders } from "../../../service/signing.ts";
import type { UsageReport } from "../../../service/usage.ts";
import { checkedUsageReport, readTokenUsage, readUsage } from "../../../service/usage.ts";
import { readReceipt } from "../../../service/receipts.ts";
import { readLedger } from "../../../service/ledger.ts";
import { readSecret } from "../../../service/sandbox-runner/secret.ts";
import type { Driver } from "../catalogue.ts";
import { parseHealth } from "../shared.ts";
import { Problem } from "../output.ts";

// The Postgres client is the service's own, which the image carries. Its name
// is a variable so the release's one-file CLI, which never reads a database,
// does not bundle it.
const postgres = "@mastra/pg";

/**
 * The service's prices and budget, read from its environment as the service reads them: a token engine's routes
 * document (TOKEN_AGENT_MODEL_ROUTES_FILE or TOKEN_AGENT_MODEL_ROUTES) with every route's prices and class, or the
 * single route's settings. No key file is read.
 */
function imageUsageSettings(env: Record<string, string | undefined>) {
  const routes = modelRoutesSource(env);
  if (routes !== undefined) return routesUsageSettings(env, parseModelRoutes(routes.read(), routes.setting, operatorMaxModelRoutes(env["TOKEN_AGENT_MAX_MODEL_ROUTES"])));
  const { provider, modelId } = singleRouteModel(env);
  return usageSettings(env, { main: qualifiedModel(provider, modelId) });
}

/** The token engine's usage from token_agent_usage in TOKEN_AGENT_SCHEMA (agent_memory by default), unsynchronised. */
async function readTokenEngineUsage(env: Record<string, string | undefined>): Promise<UsageReport> {
  let settings, prices;
  try {
    settings = databaseSettings(env);
    prices = imageUsageSettings(env);
  } catch { throw new Problem("BLOCKED", "The service's usage settings could not be read"); }
  const schema = env["TOKEN_AGENT_SCHEMA"] ?? "agent_memory";
  const { PostgresStore } = await import(postgres) as { PostgresStore: typeof Store };
  const storage = new PostgresStore({ id: "agent-core-usage-cli", ...settings, schemaName: schema, disableInit: true });
  try { return { ...await readTokenUsage(storage.db, schema, prices), consistency: { source: "database" as const, settled: false } }; }
  catch { throw new Problem("BLOCKED", "The token engine's model usage could not be read"); }
  finally { await storage.close(); }
}

/**
 * The secret the token engine checks POST /v1/usage with: the relay's, from TOKEN_AGENT_RELAY_SECRET_FILE as the engine
 * reads it, else AGENT_CORE_ROCKETCHAT_APP_SECRET.
 */
function tokenUsageSecret(env: Record<string, string | undefined>): string {
  const file = env["TOKEN_AGENT_RELAY_SECRET_FILE"]?.trim();
  if (file === undefined || file === "") return env["AGENT_CORE_ROCKETCHAT_APP_SECRET"] ?? "";
  try { return readFileSync(file, "utf8").trim(); } catch { throw new Problem("BLOCKED", "The relay secret file could not be read"); }
}

/** The connection failures that mean no service is listening where the CLI looks (Node's codes and undici's own). */
const unreachableCodes = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ENETDOWN", "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"]);

/** Whether a fetch failure is one of those, by the code of the error or of a cause it carries (bounded, never its text). */
function unreachable(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 4 && typeof at === "object" && at !== null; depth += 1) {
    const { code, cause } = at as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && unreachableCodes.has(code)) return true;
    at = cause;
  }
  return false;
}

export function imageDriver(env: Record<string, string | undefined> = process.env): Driver {
  // The port follows the startup mode: the token engine (any of its three entry settings,
  // service/token-agent/main.ts) listens on TOKEN_AGENT_PORT or 8090 and ignores AGENT_CORE_PORT;
  // the legacy service listens on AGENT_CORE_PORT or 8080.
  const tokenMode = env["TOKEN_AGENT_REGISTRY"] !== undefined || env["TOKEN_AGENT_PAGE_URL"] !== undefined || env["TOKEN_AGENT_RECORD"] !== undefined;
  const defaultPort = tokenMode ? (env["TOKEN_AGENT_PORT"] ?? "8090") : (env["AGENT_CORE_PORT"] ?? "8080");
  const service = (env["AGENT_CORE_SERVICE_URL"] ?? `http://127.0.0.1:${defaultPort}`).replace(/\/+$/, "");
  const app = env["AGENT_CORE_ROCKETCHAT_APP_URL"];
  const tokenUsage = () => readTokenEngineUsage(env);
  return {
    name: "image",
    async usage() {
      let response: Response | undefined;
      // The token engine's POST /v1/usage takes a nonce, accepted once, signed with the relay's secret.
      const body = tokenMode ? JSON.stringify({ kind: "usage", nonce: randomUUID() }) : "{}";
      const secret = tokenMode ? tokenUsageSecret(env) : env["AGENT_CORE_ROCKETCHAT_APP_SECRET"] ?? "";
      try {
        // A redirect is the service answering, never a sign it is away: it comes back as a response and is refused below.
        response = await fetch(`${service}/v1/usage`, { method: "POST", headers: signedHeaders(secret, body), body, redirect: "manual", signal: AbortSignal.timeout(6000) });
      } catch (error) {
        if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) throw new Problem("BLOCKED", "The running service's usage read did not finish");
        // Only a connection that could not be made at all means no service is there; a TLS, protocol or other failure
        // may be a service that answered, so it is refused rather than read around.
        if (!unreachable(error)) throw new Problem("BLOCKED", "The running service's usage read failed before it answered");
        // No reachable service: retain a clearly marked, unsynchronised database read.
      }
      if (response !== undefined) {
        // Only 200 carries a whole report: any other status, a 2xx such as 206 partial content included, is refused.
        if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); throw new Problem("BLOCKED", "The running service refused the usage read"); }
        let report: UsageReport | undefined;
        try { report = checkedUsageReport(await response.json()); } catch { report = undefined; }
        if (report === undefined) throw new Problem("BLOCKED", "The running service's usage read was invalid");
        return report;
      }
      // Only an unreachable service: its own tables, unsynchronised, with every route's class and prices.
      if (tokenMode) return await tokenUsage();
      let settings;
      let prices;
      try {
        settings = databaseSettings(env);
        prices = imageUsageSettings(env);
      } catch { throw new Problem("BLOCKED", "The service's usage settings could not be read"); }
      const { PostgresStore } = await import(postgres) as { PostgresStore: typeof Store };
      const storage = new PostgresStore({ id: "agent-core-usage-cli", ...settings, schemaName: "agent_memory", disableInit: true });
      try { return { ...await readUsage(storage.db, "agent_memory", prices), consistency: { source: "database" as const, settled: false } }; }
      catch { throw new Problem("BLOCKED", "The service's model usage could not be read; it needs a release with usage counting"); }
      finally { await storage.close(); }
    },
    team: env["AGENT_CORE_TEAM"] ?? "",
    ...(app === undefined ? {} : { workspace: new URL(app).origin }),
    async show() {
      let text: string, unavailable: boolean;
      try {
        const response = await fetch(`${service}/healthz`, { signal: AbortSignal.timeout(20_000) });
        // The token engine answers 503, with its per-agent state, when no agent listens.
        unavailable = response.status === 503;
        text = response.ok || unavailable ? await response.text() : "";
      } catch {
        throw new Problem("ERROR", "The service beside this container is unreachable");
      }
      const parsed = parseHealth(text, unavailable);
      // A 503 counts only as the token engine's own report; from the legacy service it means down, as before.
      const health = unavailable && parsed?.agents === undefined ? undefined : parsed;
      // A copy waiting for ownership answers /healthz but is not ready (ADR 0050).
      return { services: health === undefined ? [] : [{ name: "api", state: "running", health: health.ownership === "waiting" ? "waiting for ownership" : "healthy", image: "" }], ...(health === undefined ? {} : { health }) };
    },
    // The service's database, from the settings the service reads; it reads the ledger's table and changes nothing (ADR 0047).
    async receipt(replyId) {
      let settings;
      try { settings = databaseSettings(env); } catch { throw new Problem("BLOCKED", "The service's database settings are not here"); }
      const { PostgresStore } = await import(postgres) as { PostgresStore: typeof Store };
      const storage = new PostgresStore({ id: "agent-core-receipt-cli", ...settings, schemaName: "agent_memory", disableInit: true });
      try { return await readReceipt(storage.db, "agent_memory", replyId); }
      catch { throw new Problem("BLOCKED", "The service's run receipts could not be read"); }
      finally { await storage.close(); }
    },
    async ledger(query) {
      let settings;
      try {
        settings = databaseSettings(env);
      } catch (error) {
        throw new Problem("BLOCKED", `The service's database settings are not here: ${error instanceof Error ? error.message : "unreadable"}`);
      }
      const { PostgresStore } = await import(postgres) as { PostgresStore: typeof Store };
      const storage = new PostgresStore({ id: "agent-core-cli", ...settings, schemaName: "agent_memory", disableInit: true });
      try {
        // One more row than asked tells whether more match; this is the only place that reads it.
        const rows = await readLedger(storage.db, "agent_memory", { ...query, limit: query.limit + 1 });
        return { rows: rows.slice(0, query.limit), truncated: rows.length > query.limit };
      } catch (error) {
        // Postgres's undefined_table: a release before the ledger, or a service that has not started since.
        const missing = (error as { code?: unknown } | null)?.code === "42P01";
        throw new Problem("BLOCKED", missing ? "This service's database has no access ledger yet: it is created when a release with it starts" : "The service's database could not be read");
      } finally {
        await storage.close();
      }
    },
    // The engine's own Step 8 (service/token-agent/self-check-io.ts), from the settings the engine reads: one signed,
    // read-only GET /v1/doctor, bounded to five seconds. It never asks the runner to run anything.
    async sandboxDoctor() {
      const target = env["TOKEN_AGENT_SANDBOX_URL"];
      if (target === undefined || target === "") return undefined;
      let keys;
      try { keys = readSecret(env["TOKEN_AGENT_SANDBOX_SECRET_FILE"] ?? "", "TOKEN_AGENT_SANDBOX_SECRET_FILE"); }
      catch { throw new Problem("BLOCKED", "The sandbox secret file could not be read here"); }
      const { checkSandboxRunner } = await import("../../../service/token-agent/self-check-io.ts");
      return await checkSandboxRunner({ target, keys }, 5000);
    },
  };
}
