import { browserOnlineIsolationState, type RunnerDoctor } from "../sandbox-runner/protocol.ts";
import type { InternetCeiling } from "./config.ts";
import { aboveCeiling, type InternetMode, internetModes, type InternetPolicy, internetRefusal } from "./egress-policy.ts";

export function runnerInternetMode(doctor: RunnerDoctor | undefined): InternetMode | undefined {
  if (!doctor?.ready || !doctor.egress || !doctor.incarnation || !doctor.runnerRevision || !doctor.commandImage) return undefined;
  return internetModes.find(mode => mode === doctor.internetCeiling);
}

export function browserOnlineReady(doctor: RunnerDoctor | undefined): boolean {
  if (!doctor?.ready || !doctor.browser || !doctor.browserSessions || !doctor.browserDriver) return false;
  const state = browserOnlineIsolationState(doctor);
  return state === "container-opt-in" || state === "gvisor";
}

export interface InternetState {
  effective: InternetMode;
  sites: readonly string[];
  reason?: "internet-revoke-pending";
}

// Commands and Browser share the choice. A host list is only a limit, never the source of a grant.
export function internetState(policy: InternetPolicy, ceiling: InternetCeiling | undefined, doctor: RunnerDoctor | undefined, pending = false, operatorOffline = false): InternetState {
  const setting = policy.internet ?? "none";
  const offline: InternetState = { effective: "none", sites: [] };
  if (pending) return { ...offline, reason: "internet-revoke-pending" };
  if (operatorOffline || setting === "none" || !ceiling || ceiling.mode === "none") return offline;
  const maximum = runnerInternetMode(doctor);
  if (!maximum) return offline;
  const limit = aboveCeiling(ceiling.mode, maximum) ? maximum : ceiling.mode;
  if (limit === "none") return offline;
  if (setting === "full" && limit === "full") return { effective: "full", sites: [] };
  const sites = (policy.allowList ?? []).filter(host => !internetRefusal({ internet: "allow-list", allowList: [host] }, ceiling));
  return sites.length ? { effective: "allow-list", sites } : offline;
}

/** Effective host internet mode for shared surfaces (page-report, skill-state): lower of engine and signed runner ceilings. */
export function hostInternetMode(ceiling: InternetCeiling | undefined, doctor: RunnerDoctor | undefined, operatorOffline = false): InternetMode {
  if (operatorOffline || !ceiling || ceiling.mode === "none") return "none";
  const maximum = runnerInternetMode(doctor);
  if (!maximum) return "none";
  return aboveCeiling(ceiling.mode, maximum) ? maximum : ceiling.mode;
}

const internetChoice = (policy: InternetPolicy): string => JSON.stringify([policy.internet ?? "none", [...policy.allowList ?? []].sort()]);

export function sameInternetChoice(before: InternetPolicy, after: InternetPolicy): boolean {
  return internetChoice(before) === internetChoice(after);
}

export function grantRefusal(policy: InternetPolicy, ceiling: InternetCeiling | undefined, prior?: InternetPolicy) {
  return prior && sameInternetChoice(prior, policy) ? undefined : internetRefusal(policy, ceiling);
}
