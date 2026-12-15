import { invalidSetting } from "./setting-error.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveSet } from "./capabilities.ts";
import { loadConfig } from "./config.ts";
import { routeConsole } from "./console.ts";
import { instructions } from "./instructions.ts";
import { loadSkills, readSource } from "./skills.ts";
import { versions } from "./status.ts";
import { refuseOfflineServices } from "./offline.ts";
import { loadTeam, skillUnion, teamsDir } from "./team.ts";
import { offlineHeld } from "./tools/catalogue.ts";

// A start loads every file it needs before any port,
// ownership session, table, timer or provider call. Steps are fixed names;
// callers report only the step and the error's class/code, never its message.
export async function loadStartup(step: (name: string) => void, log: (line: Record<string, unknown>) => void) {
  step("configuration");
  const config = loadConfig(process.env);
  if (config.offline) await refuseOfflineServices(process.env);
  if (config.github.mode === "public" && config.github.tokenIgnored === true) {
    log({ event: "github-token-ignored", reason: "public-mode" });
  }
  step("team");
  let team = loadTeam(teamsDir, process.env["AGENT_CORE_TEAM"], process.env["AGENT_CORE_TOOLS_OFF"]);
  if (config.offline) {
    // The offline profile (offline.ts): the team's tools that reach a public host leave its ceiling, as if turned off
    // here, and agents that tick one run without it. One line says so, with fixed codes and counts only.
    const held = offlineHeld(team.tools, config);
    team = { ...team, tools: team.tools.filter((tool) => !held.includes(tool)), toolsOff: [...team.toolsOff, ...held], offlineHeld: held };
    log({ event: "offline-profile-active", docs: "off", heldTools: held.length, modelRoutes: config.modelRoutes?.catalogue.routes.length ?? 1, connectors: "private-only", telemetry: "off" });
  }
  step("skills pin");
  // The deployment's skills source decides what is served; a team folder that pins its own skills.json needs exactly it.
  const source = readSource(config.skillsDir);
  const wanted = team.skills;
  const same = (a: string[], b: string[]) => [...a].sort().join("\n") === [...b].sort().join("\n");
  if (wanted !== undefined && (source?.repository !== wanted.repository || source.commit !== wanted.commit || !same(source.skills, wanted.skills) || !same(source.available ?? [], wanted.available ?? []))) throw new Error("pin mismatch");
  if (source !== undefined) team = { ...team, skills: source };
  instructions(team, new Date().toISOString().slice(0, 10), effectiveSet(team));
  if (config.peerBots.some((peer) => peer.username.toLowerCase() === `${team.app.nameSlug}.bot`)) throw invalidSetting("AGENT_CORE_PEER_BOTS", "lists this bot's own username; list only the other bots on the workspace");
  routeConsole(log, skillUnion(team.skills));
  let skills: Awaited<ReturnType<typeof loadSkills>> | { names: string[] } = { names: [] };
  if (source !== undefined) {
    step("skills");
    const loaded = await loadSkills(config.skillsDir, skillUnion(source), log, config.skillsRequireStatedNeeds);
    team = { ...team, skillCatalogue: loaded.catalogue };
    skills = loaded;
  }
  step("version");
  const root = join(import.meta.dirname, "..");
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(readFileSync(join(root, "version.txt"), "utf8").trim())) throw new Error("invalid release version");
  step("app manifest");
  JSON.parse(readFileSync(join(root, "tools", "token-app", "app.json"), "utf8"));
  const release = versions(root);
  if (release.version === undefined || release.appVersion === undefined) throw new Error("invalid release version");
  step("changelog");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  return { config, team, skills, release, changelog, teamPinned: wanted !== undefined };
}
