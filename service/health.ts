import { randomUUID } from "node:crypto";
import { type Config, openRouterAttribution } from "./config.ts";
import { hasGitHubToken, probeGitHubRateLimit } from "./consumers/github.ts";
import { probeJiraMyself } from "./consumers/jira.ts";
import { modelRouteFromConfig, readOpenRouterKeyLimit } from "./consumers/model.ts";
import { classifyError } from "./failures.ts";
import { signedHeaders } from "./signing.ts";
import { KeyReadCapability, OPENROUTER_KEY_LIMIT_URL } from "./spend/capability.ts";
import { nanoDown } from "./spend/decimal.ts";
import { type Fetch } from "./tools/http.ts";
import type { UsageRecorder } from "./usage.ts";

// The health check's view of each connection. A probe is one unpaid request
// that proves the credential works; results are cached, so the container's
// health check every ten seconds does not turn into provider traffic. The
// process stays up whatever a probe says: one broken connection must not
// stop the others. A connection no tool of the team uses is `off` and gets
// no request: the model, the app and the database are probed for every team,
// Zoho Desk, Zoho CRM, GitHub and Jira only for a team with one of their
// tools on. Paid inference health probes are removed (step 2c, design §4.7).

export type ConnectionStatus = "ok" | "degraded" | "missing" | "unchecked" | "off";
export interface Connection { status: ConnectionStatus; detail?: string }
export type Probe = () => Promise<Connection>;

export interface ConnectionProbeOptions {
  /** Shared-engine health reads the spend meter's last key result without making a model request (§4.7). */
  readonly meterKeyResult?: () => Connection;
}

const probeTimeoutMs = 3000;
const modelProbeTimeoutMs = 15_000;

/** Runs every probe at most once per ttl and shares one run between callers. A probe that throws is degraded. */
export function connectionHealth(probes: Record<string, Probe>, ttl = { okMs: 300_000, degradedMs: 60_000 }) {
  let last: { at: number; ttlMs: number; connections: Record<string, Connection> } | undefined;
  let running: Promise<Record<string, Connection>> | undefined;
  let current: Record<string, Connection> = {};
  const probeAll = async (): Promise<Record<string, Connection>> => {
    current = Object.fromEntries(Object.keys(probes).map((name) => [name, { status: "unchecked", detail: "probe in progress" }]));
    const entries = await Promise.all(Object.entries(probes).map(async ([name, probe]): Promise<[string, Connection]> => {
      const timeoutMs = name === "model" ? modelProbeTimeoutMs : probeTimeoutMs;
      let timer: NodeJS.Timeout | undefined;
      let connection: Connection;
      try {
        const late = new Promise<Connection>((resolve) => { timer = setTimeout(() => { resolve({ status: "degraded", detail: `no answer within ${String(timeoutMs / 1000)} s` }); }, timeoutMs).unref(); });
        connection = await Promise.race([probe(), late]);
      } catch (error) {
        const failure = classifyError(error);
        connection = { status: "degraded", detail: failure.detail ?? failure.category };
      } finally { clearTimeout(timer); }
      current[name] = connection;
      return [name, connection];
    }));
    const connections = Object.fromEntries(entries);
    const degraded = entries.some(([, connection]) => connection.status === "degraded");
    last = { at: Date.now(), ttlMs: degraded ? ttl.degradedMs : ttl.okMs, connections };
    return connections;
  };
  return async (): Promise<{ status: "ok" | "degraded"; connections: Record<string, Connection> }> => {
    if (last === undefined || Date.now() - last.at >= last.ttlMs) running ??= probeAll().finally(() => { running = undefined; });
    // A zero ttl disables caching, including serving a previous result.
    let connections = last !== undefined && last.ttlMs > 0 ? last.connections : undefined;
    if (connections === undefined && running !== undefined) {
      // The container gives /healthz five seconds. On a cold cache wait at
      // most three; later reads serve the last result while one refresh runs.
      let timer: NodeJS.Timeout | undefined;
      try {
        connections = await Promise.race([running, new Promise<Record<string, Connection>>((resolve) => {
          timer = setTimeout(() => { resolve({ ...current }); }, probeTimeoutMs).unref();
        })]);
      } finally { clearTimeout(timer); }
    }
    connections ??= {};
    return { status: Object.values(connections).some((connection) => connection.status === "degraded") ? "degraded" : "ok", connections };
  };
}

const byStatus = (service: string, status: number): Connection => status >= 200 && status < 300 ? { status: "ok" } : { status: "degraded", detail: status === 401 || status === 403 ? `${service} refused the credential (HTTP ${String(status)})` : `${service} answered HTTP ${String(status)}` };

const off: Connection = { status: "off", detail: "no tool of this team uses it" };

/**
 * The probes for the service's connections. `team.name` names the team in
 * OpenRouter's app attribution; `team.tools` decides which of Zoho Desk,
 * Zoho CRM, GitHub and Jira it probes. Model key reads route through
 * `service/consumers/model.ts` under a pinned `key-limit-read` capability,
 * and shared-engine health reads the meter's last key result without sending
 * a model request (step 2c, design §4.7).
 */
export function connectionProbes(
  config: Pick<Config, "appUrl" | "appSecret" | "model" | "github" | "jira">,
  fetchImpl: Fetch,
  database: { oneOrNone(query: string): Promise<unknown> },
  team: { name: string; tools: readonly string[] },
  _usage?: UsageRecorder,
  options?: ConnectionProbeOptions,
): Record<string, Probe> {
  const uses = (prefix: string): boolean => team.tools.some((tool) => tool.startsWith(prefix));
  const onlyFor = (prefix: string, probe: Probe): Probe => uses(prefix) ? probe : () => Promise.resolve(off);
  return {
    model: async () => {
      if (options?.meterKeyResult !== undefined) return options.meterKeyResult();
      // Never the provider's public host for a model the operator moved to its own address.
      if (config.model.url !== undefined) return { status: "unchecked", detail: "not checked: the model is at the address AGENT_CORE_MODEL_URL sets, which has no check yet" };
      if (config.model.provider !== "openrouter") return { status: "unchecked", detail: `not checked, since there is no check for ${config.model.provider}, and the OpenRouter data policy does not apply` };
      const capability = new KeyReadCapability({
        purpose: "key-limit-read",
        url: OPENROUTER_KEY_LIMIT_URL,
        expiresAt: performance.now() + 5000,
      });
      const result = await readOpenRouterKeyLimit({
        route: modelRouteFromConfig(config.model),
        capability,
        headers: openRouterAttribution(config.model),
        signal: AbortSignal.timeout(probeTimeoutMs),
        transport: fetchImpl,
      });
      if (result.status < 200 || result.status >= 300) return byStatus("OpenRouter", result.status);
      const remainingText = result.data?.limit_remaining;
      if (remainingText !== undefined && remainingText !== null) {
        const remaining = nanoDown(remainingText);
        if (remaining !== undefined && remaining <= 0n) return { status: "degraded", detail: "the key has no credit left" };
      }
      return { status: "ok" };
    },
    rocketchat: async () => {
      // A signed request without a room: the app answers 400 when it accepts the signature, 401 when the secrets differ.
      const body = JSON.stringify({ nonce: randomUUID() });
      const response = await fetchImpl(`${config.appUrl}/thread`, { method: "POST", headers: signedHeaders(config.appSecret, body), body, redirect: "error", signal: AbortSignal.timeout(probeTimeoutMs) });
      await response.body?.cancel();
      if (response.status === 400) return { status: "ok" };
      return response.status === 401 ? { status: "degraded", detail: "the app refused the shared secret (HTTP 401)" } : byStatus("The Rocket.Chat app", response.status);
    },
    // Without a token the GitHub tools ask as anyone, which /rate_limit answers too
    // and does not count; code search, compare and the folder listing need the token.
    github: onlyFor("github_", async () => {
      const configured = hasGitHubToken(config.github);
      if (!configured && ["github_search_code", "github_compare", "github_list_dir"].some(uses)) return { status: "missing", detail: "no token: code search, compare and folder listing are off" };
      const response = await probeGitHubRateLimit(config.github, fetchImpl, AbortSignal.timeout(probeTimeoutMs));
      await response.body?.cancel();
      return byStatus("GitHub", response.status);
    }),
    // Who the token belongs to, which proves it works without reading an issue.
    jira: onlyFor("jira_", async () => {
      if (config.jira === undefined) return { status: "missing", detail: "not set up, so its tools are off" };
      const response = await probeJiraMyself(config.jira, fetchImpl, AbortSignal.timeout(probeTimeoutMs));
      await response.body?.cancel();
      return byStatus("Jira", response.status);
    }),
    database: async () => {
      await database.oneOrNone("select 1 as ok");
      return { status: "ok" };
    },
  };
}
