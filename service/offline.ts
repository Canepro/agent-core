import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Config, DataPolicy, DeclaredDataPolicy } from "./config.ts";
import { cloudMetadataV6, privateAddress } from "./private-address.ts";
import { invalidSetting, SettingRefusal } from "./setting-error.ts";

// The offline profile (ADR 0073, slice 1): one operator switch for an engine on a network with no way out. While it
// is on, nothing the engine is configured to call may be a public host. A host setting that names one stops the start
// and names the setting, never its value: a model route that is not operator-local (here for the single route,
// model-catalogue.ts for a routes document at start and on every reload), public web search, the weather contact,
// GitHub's token, Jira's credentials and OpenRouter's key read. Connectors dial private addresses only
// (connections/address.ts), checked at every call because the operator's connector command edits them live. The tools
// that reach a public host (tools/catalogue.ts offlineHeld) leave the host's ceiling at start (startup.ts); an agent
// that ticks one keeps running without it and reports it withheld as not-available-offline, so one tick on the Agents
// page never stops the engine. Host names under resolved-address pinning and offline docs are later slices.

export const offlineSetting = "AGENT_CORE_OFFLINE";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * An offline refusal: the fixed reason and the settings' names, which the start log carries (setting-error.ts
 * refusalFields), so the operator sees what to change without a value.
 */
const offlineRefusal = (setting: string, detail: string, ...related: string[]) =>
  new SettingRefusal("offline-public-destination", [setting, ...related, offlineSetting], `${setting} ${detail}`);

/** AGENT_CORE_OFFLINE: `true` or `false`, false when unset or empty; any other value refuses the start. */
export function offline(env: Env = process.env): boolean {
  const value = env[offlineSetting]?.trim();
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw invalidSetting(offlineSetting, "must be true or false");
}

const metadataReach = new BlockList();
metadataReach.addSubnet("169.254.0.0", 16, "ipv4");
metadataReach.addSubnet("fe80::", 10, "ipv6");
metadataReach.addAddress(cloudMetadataV6, "ipv6");

/**
 * An address the offline profile admits: a literal loopback or private-network address (private-address.ts), but never
 * a link-local one, which holds the cloud metadata address, nor that address over IPv6. Outside the profile they stay as
 * they are.
 */
function offlineAddress(host: string): boolean {
  const ip = host.replace(/^\[|\]$/g, "");
  try { privateAddress(ip, offlineSetting); } catch { return false; }
  return !metadataReach.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4");
}

interface RouteModel { readonly dataPolicy?: DataPolicy | DeclaredDataPolicy | undefined; readonly url?: string | undefined }

/**
 * While offline, a route must be operator-local, a literal loopback or private-network address (ADR 0067), and not
 * link-local. `where` names a routes document's route (`routes[0].`), empty for the single route's own settings.
 */
export function refuseOfflineRoute(model: RouteModel, settings: { readonly policy: string; readonly url: string }, where: string, on: boolean): void {
  if (!on) return;
  if (model.dataPolicy === undefined || !("class" in model.dataPolicy) || model.dataPolicy.class !== "operator-local") {
    throw offlineRefusal(settings.policy, `${where === "" ? "" : `${where}dataPolicy.class `}must be operator-local while ${offlineSetting} is true: no public model address is reached offline`);
  }
  if (model.url !== undefined && !offlineAddress(new URL(model.url).hostname)) {
    throw offlineRefusal(settings.url, `${where === "" ? "" : `${where}url `}must not be a link-local or cloud metadata address while ${offlineSetting} is true`);
  }
}

/** While offline, every route a routes document lists, on or off, is operator-local: at start and on each reload. */
export function refuseOfflineRoutes(catalogue: { readonly setting: string; readonly routes: readonly { readonly model: RouteModel }[] }, on: boolean): void {
  const settings = { policy: catalogue.setting, url: catalogue.setting };
  catalogue.routes.forEach((route, index) => { refuseOfflineRoute(route.model, settings, `routes[${String(index)}].`, on); });
}

// The other addresses the engine calls, and the proxy settings that would carry its calls elsewhere. The connector fence
// refuses the same services inside any range an operator opens (service-addresses.ts).
export const serviceSettings = ["TOKEN_AGENT_RC_URL", "TOKEN_AGENT_PAGE_URL", "AGENT_CORE_ROCKETCHAT_APP_URL", "TOKEN_AGENT_RELAY_NOTIFY_URL", "TOKEN_AGENT_RELAY_ROLES_URL", "TOKEN_AGENT_RELAY_UPDATE_URL", "TOKEN_AGENT_SANDBOX_URL"];
const proxySettings = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]);

/**
 * While offline, each service address and proxy setting that is set must be on the operator's network: a literal address
 * the profile admits, or a name every one of whose addresses it admits at start. A name that does not resolve is refused,
 * since nothing shows where it would go. A `unix:` socket is local. The first one that fails stops the start, by name; a
 * lowercase proxy setting is named in capitals, the only form the start log keeps.
 */
export async function refuseOfflineServices(env: Env): Promise<void> {
  for (const setting of [...serviceSettings, ...proxySettings]) {
    const value = env[setting]?.trim();
    if (value === undefined || value === "" || value.startsWith("unix:")) continue;
    const host = URL.canParse(value) ? new URL(value).hostname.replace(/^\[|\]$/g, "") : "";
    const addresses = host === "" ? [] : isIP(host) !== 0 ? [host] : await lookup(host, { all: true }).then((found) => found.map((one) => one.address), () => []);
    if (addresses.length === 0 || !addresses.every(offlineAddress)) {
      throw offlineRefusal(setting.toUpperCase(), `must be a private-network address, not link-local or cloud metadata, while ${offlineSetting} is true`);
    }
  }
}

const isSet = (env: Env, name: string): boolean => (env[name]?.trim() ?? "") !== "";

/** While offline, the first host setting that names a public destination stops the start, by name. */
export function refuseOfflineDestinations(env: Env, config: { web?: Config["web"] | undefined; weather?: Config["weather"] | undefined; jira?: Config["jira"] | undefined }): void {
  if (!offline(env)) return;
  const publicHost = (setting: string, ...related: string[]) =>
    offlineRefusal(setting, `reaches a public host, so it must not be set while ${offlineSetting} is true`, ...related);
  if (config.weather !== undefined) throw publicHost("AGENT_CORE_WEATHER_CONTACT");
  if (isSet(env, "AGENT_CORE_GITHUB_TOKEN")) throw publicHost("AGENT_CORE_GITHUB_TOKEN");
  if (config.jira !== undefined) throw publicHost("AGENT_CORE_JIRA_EMAIL", "AGENT_CORE_JIRA_API_TOKEN");
  if (isSet(env, "TOKEN_AGENT_KEY_READ_SECONDS")) throw publicHost("TOKEN_AGENT_KEY_READ_SECONDS");
  if (config.web !== undefined && config.web.provider !== "searxng") {
    throw offlineRefusal("AGENT_CORE_WEB_PROVIDER", `must be none or searxng while ${offlineSetting} is true`);
  }
  if (config.web?.provider === "searxng" && config.web.dataPolicy !== "operator-local") {
    throw offlineRefusal("AGENT_CORE_WEB_DATA_POLICY", `must be operator-local while ${offlineSetting} is true`);
  }
  if (config.web?.provider === "searxng" && !offlineAddress(new URL(config.web.endpoint).hostname)) {
    throw offlineRefusal("AGENT_CORE_WEB_ENDPOINT", `must not be a link-local or cloud metadata address while ${offlineSetting} is true`);
  }
}
