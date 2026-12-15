import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";
import { refuseOfflineServices } from "./offline.ts";
import { refusalFields, SettingError } from "./setting-error.ts";

// The offline profile at the boundary every start reads, loadConfig: with AGENT_CORE_OFFLINE true, a host setting that
// names a public destination stops the start and names that setting, never its value, while a configuration whose every
// destination is on the operator's network loads. A regression that lets one public setting through breaks a row.
// Every value is synthetic.

const local: Record<string, string> = {
  AGENT_CORE_OFFLINE: "true",
  AGENT_CORE_DATABASE_URL: "postgres://agent@10.0.0.5/agent",
  AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-app-value",
  AGENT_CORE_ROCKETCHAT_APP_URL: "http://10.0.0.6:3000/api/apps/public/app-id",
  AGENT_CORE_MODEL_PROVIDER: "openai",
  AGENT_CORE_MODEL: "local-model",
  AGENT_CORE_MODEL_URL: "http://10.0.0.9:8000/v1",
  AGENT_CORE_MODEL_PLAIN_HTTP: "http://10.0.0.9:8000/v1",
  AGENT_CORE_MODEL_API_KEY: "synthetic-local-value",
  AGENT_CORE_MODEL_DATA_POLICY: "operator-local",
  AGENT_CORE_MODEL_ROUTE_CLASS: "local",
};

const singleRoute = ["AGENT_CORE_MODEL_PROVIDER", "AGENT_CORE_MODEL", "AGENT_CORE_MODEL_URL", "AGENT_CORE_MODEL_PLAIN_HTTP", "AGENT_CORE_MODEL_API_KEY", "AGENT_CORE_MODEL_DATA_POLICY", "AGENT_CORE_MODEL_ROUTE_CLASS"];
const publicRoute = { id: "groq/openai/gpt-oss-20b", provider: "groq", modelId: "openai/gpt-oss-20b", apiKeyFile: "/run/keys/groq", class: "unmetered", dailyCallCap: 5, dataPolicy: { class: "provider-attested" } };

/** The local configuration with `change` applied; an undefined value removes the setting. */
function env(change: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries({ ...local, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** The settings a refused start names, or none when the configuration loads. */
function refused(settings: Record<string, string>): { names: readonly string[]; message: string; reason?: string } {
  try {
    loadConfig(settings);
    return { names: [], message: "" };
  } catch (error) {
    if (!(error instanceof SettingError)) throw error;
    const reason = refusalFields(error)?.reason;
    return { names: error.settings, message: error.message, ...(reason === undefined ? {} : { reason }) };
  }
}

describe("the offline profile's start", () => {
  it("loads a configuration whose every destination is on the operator's network", () => {
    expect(refused(env({}))).toEqual({ names: [], message: "" });
  });

  it.each([
    ["a model route on a public address", { AGENT_CORE_MODEL_URL: "https://models.example.com/v1", AGENT_CORE_MODEL_PLAIN_HTTP: undefined, AGENT_CORE_MODEL_DATA_POLICY: "provider-attested", AGENT_CORE_MODEL_ROUTE_CLASS: "unmetered", AGENT_CORE_MODEL_DAILY_CALL_CAP: "5" }, "AGENT_CORE_MODEL_DATA_POLICY"],
    ["a routes document listing a public route", { ...Object.fromEntries(singleRoute.map((name) => [name, undefined])), TOKEN_AGENT_MODEL_ROUTES: JSON.stringify({ version: 1, routes: [publicRoute] }) }, "TOKEN_AGENT_MODEL_ROUTES"],
    ["a model route at a link-local address, where the cloud metadata service answers", { AGENT_CORE_MODEL_URL: "http://169.254.169.254:8000/v1", AGENT_CORE_MODEL_PLAIN_HTTP: "http://169.254.169.254:8000/v1" }, "AGENT_CORE_MODEL_URL"],
    ["SearXNG at a link-local address", { AGENT_CORE_WEB_PROVIDER: "searxng", AGENT_CORE_WEB_ENDPOINT: "http://169.254.169.254:8080", AGENT_CORE_WEB_DATA_POLICY: "operator-local", AGENT_CORE_WEB_CAP_FILE: "/var/lib/agent-core/web-cap.json" }, "AGENT_CORE_WEB_ENDPOINT"],
    ["public web search", { AGENT_CORE_WEB_PROVIDER: "brave", AGENT_CORE_WEB_BRAVE_API_KEY: "synthetic-brave-value", AGENT_CORE_WEB_PRICE_USD: "0", AGENT_CORE_WEB_DATA_POLICY: "provider-attested", AGENT_CORE_WEB_CAP_FILE: "/var/lib/agent-core/web-cap.json" }, "AGENT_CORE_WEB_PROVIDER"],
    ["the weather service's contact", { AGENT_CORE_WEATHER_CONTACT: "ops@example.com" }, "AGENT_CORE_WEATHER_CONTACT"],
    ["a GitHub token", { AGENT_CORE_GITHUB_TOKEN: "synthetic-github-value" }, "AGENT_CORE_GITHUB_TOKEN"],
    ["Jira credentials", { AGENT_CORE_JIRA_URL: "https://synthetic.atlassian.net", AGENT_CORE_JIRA_EMAIL: "bot@example.com", AGENT_CORE_JIRA_API_TOKEN: "synthetic-jira-value" }, "AGENT_CORE_JIRA_EMAIL"],
    ["OpenRouter's key read", { TOKEN_AGENT_KEY_READ_SECONDS: "60" }, "TOKEN_AGENT_KEY_READ_SECONDS"],
    ["a switch value other than true or false", { AGENT_CORE_OFFLINE: "yes" }, "AGENT_CORE_OFFLINE"],
  ])("refuses %s, naming the setting and never a value", (_, change, setting) => {
    const outcome = refused(env(change));
    expect(outcome.names[0]).toBe(setting);
    // The start log carries a refusal's fixed reason and settings (setting-error.ts refusalFields); a bad switch is not one.
    expect(outcome.reason).toBe(setting === "AGENT_CORE_OFFLINE" ? undefined : "offline-public-destination");
    expect(outcome.message).not.toMatch(/synthetic|example\.com|10\.0\.0\./);
  });

  it("leaves every one of those settings alone with the switch off", () => {
    expect(refused(env({ AGENT_CORE_OFFLINE: undefined, AGENT_CORE_WEATHER_CONTACT: "ops@example.com", TOKEN_AGENT_KEY_READ_SECONDS: "60" })).names).toEqual([]);
  });
});

describe("the offline profile's check of the engine's other addresses", () => {
  const services = { AGENT_CORE_OFFLINE: "true", TOKEN_AGENT_RC_URL: "http://localhost:3000", AGENT_CORE_ROCKETCHAT_APP_URL: "http://10.0.0.6:3000", TOKEN_AGENT_RELAY_UPDATE_URL: "http://localhost:3000/update", TOKEN_AGENT_SANDBOX_URL: "unix:/run/sandbox/runner.sock" };
  const refusedService = (env: Record<string, string>) => refuseOfflineServices(env).then(() => undefined, (error: unknown) => { const refusal = refusalFields(error); return refusal === undefined ? error : [refusal.reason, refusal.settings[0]]; });

  it("admits private addresses, a name that resolves to one, and a local socket", async () => {
    expect(await refusedService(services)).toBeUndefined();
  });

  it.each([
    ["a public Rocket.Chat address", { TOKEN_AGENT_RC_URL: "https://203.0.113.6" }, "TOKEN_AGENT_RC_URL"],
    ["a public Agents page address", { TOKEN_AGENT_PAGE_URL: "https://203.0.113.7/api" }, "TOKEN_AGENT_PAGE_URL"],
    ["a public proxy, in either case", { https_proxy: "http://203.0.113.8:3128" }, "HTTPS_PROXY"],
    ["a link-local relay address", { TOKEN_AGENT_RELAY_NOTIFY_URL: "http://169.254.169.254/notify" }, "TOKEN_AGENT_RELAY_NOTIFY_URL"],
    ["the cloud metadata address over IPv6", { TOKEN_AGENT_PAGE_URL: "http://[fd00:ec2::254]/api" }, "TOKEN_AGENT_PAGE_URL"],
  ])("refuses %s by its setting's name", async (_, change, setting) => {
    expect(await refusedService({ ...services, ...change })).toEqual(["offline-public-destination", setting]);
  });
});
