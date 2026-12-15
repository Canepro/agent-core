import { invalidSetting, SettingError } from "./setting-error.ts";
import { parseInstructions, type InstructionPart } from "./instruction-template.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { coreHelp, helpNote } from "./help.ts";
import { corePersona, linesWith, namesWith, type Persona } from "./persona.ts";
import { fileTools, isToolName, type ToolName } from "./tools/catalogue.ts";
import { agentIdPattern } from "./agent-id.ts";
import type { SkillCatalogue } from "./skill-state.ts";

// A team is a folder under teams/, chosen by AGENT_CORE_TEAM (ADR 0031):
//   team.json         the agent, the tools it turns on, its slash command, an
//                     optional persona override (display name, voice file,
//                     any of the fixed lines, and the footer's names for its
//                     skills), optional attachments (defaults to true; set
//                     false to forbid tools that read files), and optional
//                     images (defaults to false; set true to allow image reads,
//                     ADR 0035)
//   instructions.md   the model's standing instructions; {{today}} becomes the date
//   skills.json       optional: the skills commit the deployment's skills
//                     source must hold; without it the source decides (#89)
//   help.md           optional: the team's help note template for about_me;
//                     service/help.ts has the core one
// This file reads one folder and checks every field, so a mistake stops the
// service at start-up with a message that names the file and the field.
// The host may also turn named tools off for its deployment with
// AGENT_CORE_TOOLS_OFF (docs/configuration.md#turning-tools-off): the team's
// list, less those, is the list the service runs with.

export interface SkillPin { repository: string; commit: string; skills: string[]; available?: string[] }

/** One checked ceiling, used by release, startup, discovery and packaging. */
export function skillUnion(pin: SkillPin | undefined): string[] {
  return pin === undefined ? [] : [...pin.skills, ...(pin.available ?? [])];
}

export function checkedPin(value: unknown): SkillPin {
  const pin = object(value, "skills.json");
  const list = (key: string): string[] => {
    const value = pin[key];
    if (!Array.isArray(value) || value.some((name: unknown) => typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))) throw new Error(`skills.json.${key} must be a list of skill ids`);
    const result = value as string[];
    if (new Set(result).size !== result.length) throw new Error(`skills.json.${key} lists a name twice`);
    return result;
  };
  const skills = list("skills"), available = pin["available"] === undefined ? undefined : list("available");
  if (skills.length + (available?.length ?? 0) === 0) throw new Error("skills.json must pin at least one default or available skill");
  if (skills.some((id) => available?.includes(id))) throw new Error("skills.json default and available skills must be disjoint");
  return { repository: text(pin, "repository", "skills.json", /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), commit: text(pin, "commit", "skills.json", /^[0-9a-f]{40}$/), skills, ...(available === undefined ? {} : { available }) };
}

export interface CapabilityDependency { skill: string; tools: ToolName[]; hard?: boolean }

export interface Team {
  /** The folder's name, AGENT_CORE_TEAM's value, such as support. */
  name: string;
  agent: { id: string; name: string; description: string };
  tools: ToolName[];
  /** The tools team.json turns on that AGENT_CORE_TOOLS_OFF turns off on this deployment; `tools` leaves them out. */
  toolsOff: ToolName[];
  /**
   * Set only while the offline profile is on (offline.ts, startup.ts): the tools team.json turns on that reach a public
   * host, which `tools` leaves out and `toolsOff` lists. An agent that ticks one runs without it and reports it withheld
   * as not-available-offline instead of being refused.
   */
  offlineHeld?: readonly ToolName[];
  /** Declared by the team: hard pairs remove; soft evidence dependencies warn. */
  dependencies?: CapabilityDependency[];
  /** The slash command people ask with, its example question, and the slug that names the bot user (`<nameSlug>.bot`). */
  app: { nameSlug: string; command: string; commandExample: string };
  persona: Persona;
  /** Whether the team reads files: thread uploads. On by default unless team.json sets "attachments": false. */
  attachments: boolean;
  /** Whether the team reads images (direct image uploads and image entries inside archives or emails). Off unless team.json sets "images": true. */
  images: boolean;
  instructions: string;
  instructionParts?: InstructionPart[];
  /** The help note before service/help.ts fills its placeholders: help.md's text, or the core note. */
  help: string;
  /**
   * The skills this engine serves: the skills source's pin (skills.ts readSource, set at start-up), or a team folder's
   * own skills.json, which the source must then match. Undefined runs with no skills.
   */
  skills: SkillPin | undefined;
  /** Each served skill's summary and needs, read from the source at start-up (skill-state.ts). */
  skillCatalogue?: SkillCatalogue | undefined;
}

/** The teams/ folder of this checkout or image. */
export const teamsDir = join(import.meta.dirname, "..", "teams");

const slug = /^[a-z0-9][a-z0-9-]{0,40}$/;

type Json = Record<string, unknown>;

function object(value: unknown, where: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} must be an object`);
  return value as Json;
}

function text(from: Json, key: string, where: string, pattern?: RegExp): string {
  const value = from[key];
  if (typeof value !== "string" || value.trim() === "" || (pattern !== undefined && !pattern.test(value))) throw new Error(`${where}.${key} must be ${pattern === undefined ? "a non-empty string" : `a string matching ${String(pattern)}`}`);
  return value;
}

function names(from: Json, key: string, where: string, pattern: RegExp): string[] {
  const value = from[key];
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || !pattern.test(item))) throw new Error(`${where}.${key} must be a non-empty list of names matching ${String(pattern)}`);
  const list = value as string[];
  if (new Set(list).size !== list.length) throw new Error(`${where}.${key} lists a name twice`);
  return list;
}

/** A text file of the team folder, or "" when it is missing or unreadable; the caller names the field. */
function readText(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

function readJson(path: string, where: string): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${where} is missing or is not JSON`);
  }
  return object(parsed, where);
}

/**
 * AGENT_CORE_TOOLS_OFF: tool ids separated by commas, spaces or new lines, or nothing. Each must be one the team turns
 * on, so a misspelt or stale id stops start-up instead of looking active and turning nothing off. Errors give the
 * position, never the value.
 */
function toolsOffOf(value: string | undefined, tools: readonly string[]): ToolName[] {
  const listed = (value ?? "").split(/[\s,]+/).filter((item) => item !== "");
  const wrong = listed.flatMap((item, index) => isToolName(item) && tools.includes(item) ? [] : [String(index)]);
  if (wrong.length > 0) throw invalidSetting("AGENT_CORE_TOOLS_OFF", `names a tool that team.json does not turn on, at position ${wrong.join(", ")} (from 0)`, "team.json");
  return [...new Set(listed)].filter(isToolName);
}

/**
 * Reads and checks one team folder. `name` is AGENT_CORE_TEAM's value; error messages never repeat it. `toolsOff` is
 * AGENT_CORE_TOOLS_OFF's value, the host's tools to leave out; unset or empty, the team runs every tool it turns on.
 */
export function loadTeam(dir: string, name: string | undefined, toolsOff?: string): Team {
  if (name === undefined || name.trim() === "") throw invalidSetting("AGENT_CORE_TEAM", "is required: name a folder in teams/, such as default-seat");
  if (!slug.test(name)) throw invalidSetting("AGENT_CORE_TEAM", "must be a team folder name: lower-case letters, digits and dashes");
  const folder = join(dir, name);
  if (!existsSync(join(folder, "team.json"))) throw invalidSetting("AGENT_CORE_TEAM", "names no team: teams/<team>/team.json does not exist", "team.json");

  try {
    return readTeam(folder, name, toolsOff);
  } catch (error) {
    if (error instanceof SettingError) throw error;
    throw new SettingError(["team.json"], error instanceof Error ? error.message : "invalid team configuration");
  }
}

function readTeam(folder: string, name: string, toolsOff?: string): Team {
  const file = readJson(join(folder, "team.json"), "team.json");
  const agent = object(file["agent"], "team.json.agent");
  const app = object(file["app"], "team.json.app");
  const tools = names(file, "tools", "team.json", /^[a-z0-9_]+$/);
  // The position, not the name: a configuration error never repeats a configured value.
  const unknown = tools.flatMap((tool, index) => isToolName(tool) ? [] : [String(index)]);
  if (unknown.length > 0) throw new Error(`team.json.tools has names the tool catalogue does not have, at position ${unknown.join(", ")} (from 0); service/tools/catalogue.ts lists every tool`);
  const persona = file["persona"] === undefined ? {} : object(file["persona"], "team.json.persona");
  const voiceFile = persona["voice"] === undefined ? undefined : text(persona, "voice", "team.json.persona", /^[A-Za-z0-9_-]+\.md$/);
  const voice = voiceFile === undefined ? corePersona.voice : readText(join(folder, voiceFile));
  if (voice.trim() === "") throw new Error("team.json.persona.voice names a file that is missing, unreadable or empty");
  const lines = linesWith(persona["lines"] === undefined ? {} : object(persona["lines"], "team.json.persona.lines"));
  const shownNames = namesWith(persona["names"] === undefined ? {} : object(persona["names"], "team.json.persona.names"));
  const attachments = file["attachments"] ?? true;
  if (typeof attachments !== "boolean") throw new Error("team.json.attachments must be true or false");
  const images = file["images"] ?? false;
  if (typeof images !== "boolean") throw new Error("team.json.images must be true or false");
  if (images && !attachments) throw new Error("team.json.images cannot be true when team.json.attachments is false");
  // A team that explicitly opts out of attachments never fetches a file, whatever its tool list says.
  if (!attachments && tools.some((tool) => (fileTools as readonly string[]).includes(tool))) throw new Error("team.json.tools turns on a tool that reads files; set team.json.attachments to true (or omit it) to let the team read files, or take the tool off");
  const instructionText = readText(join(folder, "instructions.md"));
  const instructions = instructionText.trim();
  if (instructions === "") throw new Error("teams/<team>/instructions.md is missing, unreadable or empty");
  // A team that pins no skill has no skills.json; one that has the file pins at least one skill.
  let checked: SkillPin | undefined;
  if (existsSync(join(folder, "skills.json"))) {
    try { checked = checkedPin(readJson(join(folder, "skills.json"), "skills.json")); }
    catch (error) { throw new SettingError(["skills.json"], error instanceof Error ? error.message : "invalid skills configuration"); }
  }
  const help = existsSync(join(folder, "help.md")) ? readText(join(folder, "help.md")) : coreHelp;
  if (help.trim() === "") throw new Error("teams/<team>/help.md is unreadable or empty; delete it to use the core help note");

  const off = toolsOffOf(toolsOff, tools);

  const pinned = skillUnion(checked);
  const instructionParts = parseInstructions(instructionText, { tools, skills: pinned }, `teams/${name}/instructions.md`);
  const dependencies = file["dependencies"] ?? [];
  if (!Array.isArray(dependencies)) throw new Error("team.json.dependencies must be a list");
  const declared = dependencies.map((value: unknown): CapabilityDependency => {
    const entry = object(value, "team.json.dependencies");
    const skill = text(entry, "skill", "team.json.dependencies");
    const needed = names(entry, "tools", "team.json.dependencies", /^[a-z0-9_]+$/);
    if (!pinned.includes(skill) || needed.some((name) => !tools.includes(name) || !isToolName(name)) || (entry["hard"] !== undefined && typeof entry["hard"] !== "boolean")) throw new Error("team.json.dependencies must name approved skills and tools");
    return { skill, tools: needed.filter(isToolName), ...(entry["hard"] === undefined ? {} : { hard: entry["hard"] }) };
  });
  const unnamed = Object.keys(shownNames).filter((id) => !pinned.includes(id) && !isToolName(id));
  if (unnamed.length > 0) throw new Error("team.json.persona.names names an id that is neither a skill in skills.json nor a tool in the catalogue");

  const team: Team = {
    name,
    agent: { id: text(agent, "id", "team.json.agent", agentIdPattern), name: text(agent, "name", "team.json.agent"), description: text(agent, "description", "team.json.agent") },
    tools: tools.filter(isToolName).filter((tool) => !off.includes(tool)),
    toolsOff: off,
    dependencies: declared,
    app: {
      nameSlug: text(app, "nameSlug", "team.json.app", slug),
      command: text(app, "command", "team.json.app", slug),
      commandExample: text(app, "commandExample", "team.json.app"),
    },
    persona: {
      displayName: persona["displayName"] === undefined ? corePersona.displayName : text(persona, "displayName", "team.json.persona"),
      voice,
      lines,
      names: shownNames,
    },
    attachments,
    images,
    instructions, instructionParts,
    help,
    skills: checked,
  };
  // Validates help.md placeholders at start-up; the retention value does not affect placeholder checks.
  const sampleRetentionDays = 30;
  helpNote(team, sampleRetentionDays);
  return team;
}
