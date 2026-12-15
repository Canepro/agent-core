// The CLI supplies files and token custody. Field parsing and plan lines are shared with the relay.
import { basename, resolve } from "node:path";
import { agentFields, approvedSiteLines, FieldProblem } from "../../service/admin-client/agent-fields.ts";
import { agentActiveSummary, agentLine as describeAgent, agentProblem, type AgentView } from "../../service/admin-client/agent-state.ts";
import { agentIdProblem, unavailableSkillLines } from "../../service/admin-client/agent-views.ts";
import { type AgentToken, type AgentsApi, agentsApi, writeProblem, type WriteView } from "../../service/admin-client/agents.ts";
import { bearerFromFile } from "../../service/admin-client/bearer.ts";
import { AdminError } from "../../service/admin-client/client.ts";
import { maxAddedSkills, shaShape, type SkillEdit, SkillEditRefused, type SkillSpec } from "../../service/admin-client/skills.ts";
import { skillName } from "../../service/skill-package.ts";
import type { Context } from "./catalogue.ts";
import { type Answer, Problem, unexpected, Usage } from "./output.ts";
import { adminOf, fileText as read, jsonFile } from "./shared.ts";

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** The engine's agent calls through the target's admin API. */
export async function agentsOf(context: Context): Promise<AgentsApi> {
  return agentsApi(await adminOf(context));
}

function fields(path: string, id: string): Record<string, unknown> {
  const value = jsonFile(path);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Problem("BLOCKED", `${basename(path)} is not one agent's fields`);
  const body = value as Record<string, unknown>;
  if ("token" in body || "tokenFile" in body) throw new Problem("BLOCKED", `${basename(path)} names a token; pass --bot-token-file or --host-ref instead`);
  const named = record(body["agent"])["agentId"];
  if (named !== undefined && named !== id) throw new Problem("BLOCKED", `${basename(path)} names another agent id than ${id}`);
  return body;
}

function tokenOf(context: Context, api: AgentsApi, id: string): { token: AgentToken; line: string } | undefined {
  const file = context.flags["bot-token-file"], ref = context.flags["host-ref"] === true;
  if (typeof file === "string" && ref) throw new Usage("pass --bot-token-file or --host-ref, not both");
  if (ref) return { token: { custody: "host-ref", ref: `file:${id}.token` }, line: `token: file:${id}.token in the operator's token folder` };
  if (typeof file !== "string") return undefined;
  try {
    const value = bearerFromFile(resolve(file));
    // The admin bearer as a bot's token would reach Rocket.Chat's /me on the engine's dry run, another host than the admin origin.
    if (api.holds(value)) throw new AdminError("bot-token-is-admin-bearer");
    return { token: { custody: "sealed-db", value }, line: "token: sealed in the engine's database" };
  } catch (error) {
    throw new Problem("BLOCKED", `The bot token file: ${error instanceof AdminError ? error.code : "unreadable"}`);
  }
}

/** Validate overlapping fields before the first request. The same read supplies the revision and subobjects. */
export async function agentInput(context: Context, api: AgentsApi, id: string, create: boolean, hasSkillEdit = false) {
  const problem = agentIdProblem(id);
  if (problem === "agent-not-found") throw new Usage(writeProblem("agent-id-reserved"));
  if (problem !== undefined) throw new Usage("the agent id takes lowercase letters, digits and hyphens, at most 41");
  const flags: Record<string, unknown> = { ...context.flags };
  const file = flags["file"], instructions = flags["instructions-file"], sites = flags["approved-sites-file"];
  const token = tokenOf(context, api, id);
  if (create && !token) throw new Usage("an agent needs a token: pass --bot-token-file <file> or --host-ref");
  if (typeof instructions === "string") flags["instructions-file"] = read(instructions);
  if (typeof sites === "string") { delete flags["approved-sites-file"]; flags["approved-sites"] = approvedSiteLines(read(sites)); }
  const values = typeof file === "string" ? fields(file, id) : {};
  if (hasSkillEdit && "addedSkills" in values) throw new Usage("--file and added-skill flags both set addedSkills.");
  try {
    const { body, lines } = await agentFields(id, create, flags, values, api);
    if (typeof file === "string") lines.unshift(`fields from file: ${Object.keys(values).length}`);
    if (token) { body["token"] = token.token; lines.push(token.line); }
    if (lines.length === 0 && !hasSkillEdit) throw new Usage("nothing to change: pass a field, --file, --bot-token-file or --host-ref");
    return { body, lines };
  } catch (error) {
    if (!(error instanceof FieldProblem)) throw error;
    if (error.blocked) throw new Problem("BLOCKED", error.message);
    throw new Usage(error.message);
  }
}

export { agentListFlags } from "../../service/admin-client/agent-fields.ts";

function parseSkillSpecs(flag: string, raw: string, allowEmpty: boolean): SkillSpec[] {
  if (raw === "" && allowEmpty) return [];
  const seen = new Set<string>(), out: SkillSpec[] = [];
  for (const part of raw.split(",").map((item) => item.trim())) {
    const at = part.indexOf("@");
    const name = at === -1 ? part : part.slice(0, at);
    const sha256 = at === -1 ? undefined : part.slice(at + 1);
    if (!skillName.test(name) || (sha256 !== undefined && !shaShape.test(sha256))) {
      throw new Usage(`--${flag} takes skill names as <name> or <name>@<64-hex-sha256>`);
    }
    if (seen.has(name)) throw new Usage(`--${flag} lists ${name} more than once`);
    seen.add(name);
    out.push(sha256 === undefined ? { name } : { name, sha256 });
  }
  if (out.length > maxAddedSkills) throw new Usage(`--${flag} takes at most ${String(maxAddedSkills)} skills`);
  return out;
}

export function parseSkillEdit(flags: Context["flags"]): SkillEdit | undefined {
  const add = typeof flags["add-skill"] === "string" ? parseSkillSpecs("add-skill", flags["add-skill"], false) : undefined;
  const remove = typeof flags["remove-skill"] === "string" ? parseSkillSpecs("remove-skill", flags["remove-skill"], false) : undefined;
  const replace = typeof flags["added-skills"] === "string" ? parseSkillSpecs("added-skills", flags["added-skills"], true) : undefined;
  if (add === undefined && remove === undefined && replace === undefined) return undefined;
  if (replace !== undefined && (add !== undefined || remove !== undefined)) {
    throw new Usage("pass --added-skills on its own, or use --add-skill and --remove-skill");
  }
  if (add !== undefined && remove !== undefined) {
    const removing = new Set(remove.map((one) => one.name));
    const overlap = add.find((one) => removing.has(one.name));
    if (overlap !== undefined) throw new Usage(`do not pass ${overlap.name} to both --add-skill and --remove-skill`);
  }
  return { ...(add === undefined ? {} : { add }), ...(remove === undefined ? {} : { remove }), ...(replace === undefined ? {} : { replace }) };
}

export const agentLine = (view: AgentView): string => describeAgent(agentRow(view));

/** Keep chat display names, page advice and token custody out of CLI output. */
export function agentRow(view: AgentView): AgentView {
  const row = { ...view };
  delete row.custody;
  delete row.name;
  delete row.botUsername;
  delete row.lastRefusal;
  return row;
}

/** Classify one `agents list` row for the terminal view through the shared state definition. */
export function agentViewState(row: unknown): { active: boolean; summary?: string; readOnly?: Answer } {
  const value = record(row);
  const id = value["id"], source = value["source"];
  if (typeof id !== "string" || typeof source !== "string") return { active: false };
  const route = value["routeState"];
  const summary = agentActiveSummary({
    id, source,
    ...(typeof value["retiring"] === "boolean" ? { retiring: value["retiring"] } : {}),
    ...(typeof value["held"] === "string" ? { held: value["held"] } : {}),
    ...(typeof value["token"] === "string" ? { token: value["token"] } : {}),
    ...(typeof value["listening"] === "boolean" ? { listening: value["listening"] } : {}),
    ...(route === "disabled" || route === "available" || route === "unavailable" || route === "unknown" ? { routeState: route } : {}),
  });
  const state = summary === undefined ? { active: false } : { active: true, summary };
  if (source === "admin") return state;
  const code = `agent-owned-by-${source}`;
  return { ...state, readOnly: { state: "BLOCKED", answer: `${code}. ${writeProblem(code)}` } };
}

/** Keep the CLI's status, code and exit class. */
export function explainRead(error: unknown): never {
  if (!(error instanceof AdminError)) throw error;
  if (error.status === undefined && error.code === "agent-not-found") throw new Problem("BLOCKED", agentProblem(error.code));
  if (error.status === undefined && error.code !== "agent-id-invalid") throw error;
  const { state, answer } = unexpected(error);
  throw new Problem(state, `${answer}. ${agentProblem(error.code)}`);
}

export function explainWrite(error: unknown): never {
  if (error instanceof SkillEditRefused) throw new Problem("BLOCKED", error.message);
  if (!(error instanceof AdminError)) throw error;
  if (error.code === "revision-invalid") throw new Problem("BLOCKED", "revision-invalid. This agent has no stored revision, so it cannot be changed or removed yet.");
  if (error.status === undefined) throw error;
  const { state, answer } = unexpected(error);
  const advice = error.code === "scope-required" ? "Ask the operator for write:workspace access to change agents."
    : error.code === "skill-not-pinned" ? "That skill version is not currently available on the engine. Check skills list and try again."
    : writeProblem(error.code, error.fields);
  throw new Problem(state, `${answer}. ${advice}`);
}

/** What a write did, or its dry run would do, as plan or evidence lines. */
export const writeLines = (result: WriteView, dryRun: boolean): string[] => [
  `${dryRun ? "engine dry run: " : ""}${result.change} change, revision ${String(result.revision)}`,
  ...(result.auditId === undefined ? [] : [`audit ${result.auditId}`]),
  ...unavailableSkillLines(result.skills, dryRun),
];
