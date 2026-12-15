import { currentWarnings, type AnswerFailures, type Warning } from "./warnings.ts";
import { checkedUsage, usageWords } from "./usage.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Connection, ConnectionStatus } from "./health.ts";

// The facts `/<command> status` shows (ADR 0044). The health check holds
// them; the status route picks a fixed set of fields from it and checks the
// shape of each, so a value that could be a key, a token, a URL, a host, an
// account id or an e-mail address never reaches the app. The app renders
// them; nothing here is a sentence for a person.

export const releaseVersionPattern = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

/** The release in version.txt and the relay app version in tools/token-app/app.json beside the service; a missing or odd file leaves its field out. */
export function versions(root = join(import.meta.dirname, "..")): { version?: string; appVersion?: string } {
  const read = (file: string): string | undefined => { try { return readFileSync(join(root, file), "utf8"); } catch { return undefined; } };
  const version = read("version.txt")?.trim();
  let appVersion: unknown;
  try { appVersion = (JSON.parse(read(join("tools", "token-app", "app.json")) ?? "") as { version?: unknown }).version; } catch { appVersion = undefined; }
  return { ...(version !== undefined && releaseVersionPattern.test(version) ? { version } : {}), ...(typeof appVersion === "string" && releaseVersionPattern.test(appVersion) ? { appVersion } : {}) };
}

/** The body of the signed status route. A field the health check lacks, or that fails its check, is null. */
export interface StatusFacts {
  team: string | null;
  version: string | null;
  appVersion: string | null;
  model: string | null;
  /** The OpenRouter data policy every request carries (ADR 0035); null on another provider, which has none. */
  dataPolicy: { dataCollection: "deny" | "allow"; zdr: boolean } | null;
  skillsCommit: string | null;
  memoryRetentionDays: number | null;
  /** Each person's limits (ADR 0039); the eval user's own are left out, since they name no one a reader knows. */
  questionLimits: { running: number; perHour: number; perDay: number } | null;
  status: "ok" | "degraded";
  connections: Record<string, Connection>;
  warnings: Warning[];
  usageSummary?: string;
}

/**
 * A short fact such as a version, a commit or a model id: letters, digits
 * and `._:/+-` only, so no space, `@`, `?`, `=` or `#` from a URL or an
 * address. No scheme, no AWS ARN, and no run of twelve digits, which is the
 * shape of an AWS account id.
 */
function fact(value: unknown, maximum = 120): string | null {
  if (typeof value !== "string" || value.length > maximum || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/.test(value)) return null;
  if (value.includes("//") || /(^|[/:])arn:/i.test(value) || /\d{12}/.test(value)) return null;
  return value;
}

/**
 * A connection's detail as a probe writes it (health.ts): plain words, an
 * HTTP status, an error code. Refused when it holds anything a secret, a URL,
 * a host or an address needs: `@`, `=`, `?`, `#`, `//`, a dot between a
 * letter or digit and a letter (a host name; "Rocket.Chat" is the one name
 * allowed), a run of 24 letters, digits or underscores, or 12 digits.
 */
function detail(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 200 || !/^[\p{L}\p{N} .,:;()'/_-]+$/u.test(value)) return undefined;
  const words = value.replaceAll("Rocket.Chat", "RocketChat");
  if (words.includes("//") || /[\p{L}\p{N}]\.\p{L}/u.test(words) || /[A-Za-z0-9_]{24}/.test(words) || /\d{12}/.test(words)) return undefined;
  return value;
}

const statuses = new Set<ConnectionStatus>(["ok", "degraded", "missing", "unchecked", "off"]);
const whole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000;

/** The status route's body from the health check's facts and its connections. */
export function statusFacts(health: Record<string, unknown>, checked: { connections: Record<string, Connection> } | undefined, answers: AnswerFailures = { count: 0 }): StatusFacts {
  const connections: Record<string, Connection> = {};
  for (const [name, connection] of Object.entries(checked?.connections ?? {})) {
    if (!/^[A-Za-z]{1,30}$/.test(name) || !statuses.has(connection.status)) continue;
    const words = detail(connection.detail);
    connections[name] = { status: connection.status, ...(words === undefined ? {} : { detail: words }) };
  }
  if (health["publicDocs"] === true && connections["docs"] === undefined) connections["docs"] = { status: "unchecked" };
  const policy = health["modelDataPolicy"];
  const { dataCollection, zdr } = typeof policy === "object" && policy !== null ? policy as Record<string, unknown> : {};
  const limits = typeof health["questionLimits"] === "object" && health["questionLimits"] !== null ? health["questionLimits"] as Record<string, unknown> : {};
  // A model id that fails the check still names its provider, the part before the first slash.
  const model = fact(health["model"]) ?? (typeof health["model"] === "string" ? fact(health["model"].split("/")[0], 40) : null);
  const usage = checkedUsage(health["modelUsage"]);
  return {
    ...(usage === undefined ? {} : { usageSummary: usageWords(usage) }),
    team: fact(health["team"], 40),
    version: fact(health["version"], 20),
    appVersion: fact(health["appVersion"], 20),
    model,
    dataPolicy: (dataCollection === "deny" || dataCollection === "allow") && typeof zdr === "boolean" ? { dataCollection, zdr } : null,
    skillsCommit: typeof health["skillsCommit"] === "string" && /^[0-9a-f]{7,40}$/.test(health["skillsCommit"]) ? health["skillsCommit"] : null,
    memoryRetentionDays: whole(health["memoryRetentionDays"]) ? health["memoryRetentionDays"] : null,
    questionLimits: whole(limits["running"]) && whole(limits["perHour"]) && whole(limits["perDay"]) ? { running: limits["running"], perHour: limits["perHour"], perDay: limits["perDay"] } : null,
    status: Object.values(connections).some((connection) => connection.status === "degraded") ? "degraded" : "ok",
    connections,
    warnings: currentWarnings(health, connections, answers),
  };
}
