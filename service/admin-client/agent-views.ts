import type { ChangeClass } from "../admin/narrowing.ts";
import { agentIdPattern as idShape } from "../agent-id-pattern.ts";
import { fallbackSkillReason, safeSkillReason, SKILL_STATES, type SkillState } from "../skill-reasons.ts";
import { connectorBlocks, readBrowserHealth } from "../workspace/browser-health.ts";
import type { AgentView, InternetMode, InternetReason, InternetView } from "./agent-state.ts";

export { idShape };

// Static routes take precedence over /agents/:id. A listed ID can still be reserved for lookups.
export const agentOfferRoute = "offer";
export function agentIdProblem(id: string): string | undefined {
  if (id === agentOfferRoute) return "agent-not-found";
  return idShape.test(id) ? undefined : "agent-id-invalid";
}

/** A skill's name (service/token-agent/model.ts), and every other plain word a reply may carry: a source, a state, a code. */
export const wordShape = /^[a-z0-9][a-z0-9-]{0,63}$/;
const toolShape = /^[a-z][a-z0-9_]{0,63}$/;
const userShape = /^[A-Za-z0-9_-]{1,64}$/;
const modelShape = /^[\x21-\x7e]{1,200}$/;
export const shapes = { user: userShape, tool: toolShape, word: wordShape, model: modelShape };

/** A reply missing a field its operation needs, or holding one of the wrong shape. */
export class Malformed extends Error {}
export const fail = (): never => { throw new Malformed(); };
export const object = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : fail();
/** An object a reply may leave out, read as empty when it does. */
const inner = (value: unknown): Record<string, unknown> => value === undefined ? {} : object(value);
export const text = (shape: RegExp) => (value: unknown): string | undefined => typeof value === "string" && shape.test(value) ? value : undefined;
export const list = (shape: RegExp) => (value: unknown): string[] | undefined => Array.isArray(value) && value.every((one) => typeof one === "string" && shape.test(one)) ? value as string[] : undefined;
export const count = (least: number) => (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= least ? value as number : undefined;
export const oneOf = <const T extends string>(allowed: readonly T[]) => (value: unknown): T | undefined =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : undefined;
/** A field a reply may leave out; present, it must have its shape. */
export const optional = <T>(value: unknown, read: (value: unknown) => T | undefined): T | undefined => value === undefined ? undefined : read(value) ?? fail();
export const required = <T>(value: unknown, read: (value: unknown) => T | undefined): T => read(value) ?? fail();
/** The defined fields only, so a view never prints `undefined`. */
export const defined = <T extends object>(view: T): T => Object.fromEntries(Object.entries(view).filter(([, value]) => value !== undefined)) as T;

const internetModes: readonly InternetMode[] = ["none", "allow-list", "full"];
const internetReasons: readonly InternetReason[] = [
  "internet-off", "host-internet-off", "host-internet-limited", "runner-egress-unavailable", "internet-revoke-pending", "agent-stopped", ...connectorBlocks,
];
const internetKeys = new Set(["setting", "effective", "reason", "sites"]);
const readInternetMode = oneOf(internetModes);
const readInternetReason = oneOf(internetReasons);

/** Optional effective Internet observation; unknown or inconsistent shapes are omitted without losing the agent. */
function readInternetView(value: unknown): InternetView | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Object.keys(raw).every((key) => internetKeys.has(key))) return undefined;
  const setting = readInternetMode(raw["setting"]);
  const effective = readInternetMode(raw["effective"]);
  const sites = count(0)(raw["sites"]);
  const reason = raw["reason"] === undefined ? undefined : readInternetReason(raw["reason"]);
  if (setting === undefined || effective === undefined || sites === undefined || (raw["reason"] !== undefined && reason === undefined)) return undefined;
  if (internetModes.indexOf(effective) > internetModes.indexOf(setting)) return undefined;
  if ((effective === "allow-list") !== (sites > 0)) return undefined;
  if (effective === "full" && reason !== undefined) return undefined;
  if (effective === "allow-list" && reason !== undefined && reason !== "host-internet-limited") return undefined;
  if (setting === "none" && reason !== undefined && reason !== "internet-off" && reason !== "internet-revoke-pending") return undefined;
  if (reason === "internet-off" && setting !== "none") return undefined;
  if (effective !== setting && reason === undefined) return undefined;
  return defined({ setting, effective, reason, sites });
}
/**
 * An agent row of `GET /agents`, or the whole of `GET /agents/:id` (`detail`), whose payload sits under `agent`. An
 * admin agent is a document: its revision is what If-Match names and its token state is always known, and its detail
 * carries its payload. A file or page agent has neither revision nor payload here; its owner keeps them. A payload is
 * one registry entry (service/token-agent/model.ts): its `agent` block, with the id, the bot user and the room list,
 * is required; its `profile` is optional there, as each of its fields is, and each is checked when present.
 */
function agentView(raw: unknown, detail: boolean): AgentView {
  const body = object(raw);
  const id = required(body["id"], text(idShape)), source = required(body["source"], oneOf(["admin", "file", "page"]));
  const admin = source === "admin";
  // Zero means no stored revision. The write client still requires a positive If-Match.
  const revision = admin ? required(body["revision"], count(0)) : optional(body["revision"], count(1));
  const tokenState = oneOf(["set", "missing", "unreadable"]);
  const token = admin ? required(body["token"], tokenState) : optional(body["token"], tokenState);
  const entry = detail && admin ? object(body["agent"]) : inner(body["agent"]);
  const payload = body["agent"] !== undefined || (detail && admin);
  const agent: Record<string, unknown> = payload ? object(entry["agent"]) : {}, profile = inner(entry["profile"]);
  if (payload && required(agent["agentId"], text(idShape)) !== id) fail();
  const model = profile["model"] === undefined ? undefined : object(profile["model"]);
  const roomScope = payload ? object(agent["roomScope"]) : undefined;
  const rooms = roomScope ? required(roomScope["roomIds"], (value) => Array.isArray(value) ? value.length : undefined) : undefined;
  const onlyListedRooms = roomScope ? optional(roomScope["onlyListedRooms"], (value) => typeof value === "boolean" ? value : undefined) : undefined;
  const summary = source === "page" ? inner(body["summary"]) : {};
  const refusal = source !== "admin" && body["lastRefusal"] !== undefined ? object(body["lastRefusal"]) : undefined;
  const limits = entry["limits"] === undefined ? undefined : object(entry["limits"]);
  return defined({
    name: text(/^[^\p{Cc}]{1,256}$/u)(body["name"]),
    botUsername: text(/^[A-Za-z0-9._-]{1,64}$/)(body["botUsername"]),
    lastRefusal: refusal && defined({
      at: text(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/)(refusal["at"]),
      reason: required(refusal["reason"], text(wordShape)),
      advice: text(/^[^\p{Cc}]{1,2000}$/u)(refusal["advice"]) ?? "Check the settings on the Agents page.",
    }),
    listening: optional(body["listening"], (value) => typeof value === "boolean" ? value : undefined),
    routeState: optional<AgentView["routeState"]>(body["routeState"], (value) => typeof value !== "string" ? undefined
      : value === "available" || value === "unavailable" || value === "disabled" ? value : "unknown"),
    browser: readBrowserHealth(body["browser"]),
    internet: readInternetView(body["internet"]),
    retiring: entry["state"] === "retired" ? true : undefined,
    limits: limits === undefined ? undefined : {
      running: required(limits["running"], count(1)), perHour: required(limits["perHour"], count(0)), perDay: required(limits["perDay"], count(0)),
    },
    id, source, revision, token, custody: oneOf(["sealed-db", "host-ref"])(body["custody"]), held: optional(body["held"], text(wordShape)),
    bot: payload ? optional(entry["botUserId"], text(userShape)) ?? required(agent["userId"], text(userShape)) : undefined,
    model: model === undefined ? text(/^[^\p{Cc}]{1,265}$/u)(summary["model"]) : `${required(model["provider"], text(modelShape))}/${required(model["id"], text(modelShape))}`,
    rooms: rooms ?? count(0)(summary["rooms"]),
    onlyListedRooms: onlyListedRooms ?? (typeof summary["onlyListedRooms"] === "boolean" ? summary["onlyListedRooms"] : undefined),
    roomMode: oneOf(["channels_only", "channels_and_dm", "dm_only"])(roomScope?.["mode"] ?? summary["roomMode"]),
    askerMode: oneOf(["all_users", "selected_users", "all_except_selected"])(inner(agent["askerScope"])["mode"] ?? summary["askerMode"]),
    toolCount: count(0)(summary["toolCount"]),
    tools: optional(profile["tools"], list(toolShape)),
    skills: profile["skills"] === undefined ? undefined : required(object(profile["skills"])["ids"], list(wordShape)),
  });
}

export function agentList(body: unknown): AgentView[] {
  return required(object(body)["items"], (items) => Array.isArray(items) ? items as unknown[] : undefined).map((row) => agentView(row, false));
}

export function agentDetail(body: unknown, id: string): AgentView {
  const view = agentView(body, true);
  return view.id === id ? view : fail();
}

/** Read only the subobjects PATCH replaces. These values never go into list/show output. */
export function editView(raw: unknown, id: string) {
  const view = agentDetail(raw, id);
  const agent = view.source === "admin" ? object(object(object(raw)["agent"])["agent"]) : {};
  const roomScope = inner(agent["roomScope"]), approvalPolicy = inner(agent["approvalPolicy"]);
  if (view.source === "admin") {
    required(roomScope["mode"], oneOf(["channels_only", "channels_and_dm", "dm_only"]));
    required(roomScope["roomIds"], list(userShape));
    optional(roomScope["onlyListedRooms"], (value) => typeof value === "boolean" ? value : undefined);
    if (agent["approvalPolicy"] !== undefined) {
      required(approvalPolicy["mode"], oneOf(["asker", "named_approvers"]));
      required(approvalPolicy["approverUserIds"], list(userShape));
    }
  }
  return { view, agent: { roomScope, approvalPolicy } };
}

const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : fail();
const labelShape = /^[^\p{Cc}]{1,1024}$/u;
const label = text(labelShape);
export function routeList(raw: unknown) {
  return rows(object(raw)["items"]).map((entry) => {
    const provider = required(entry["provider"], text(modelShape)), model = required(entry["model"], text(modelShape));
    const id = `${provider}/${model}`;
    if (entry["id"] !== id || provider.includes("/") || provider.length > 64) fail();
    return defined({ id, provider, model, dataPolicySummary: optional(entry["dataPolicySummary"], label),
      dataPolicyClass: optional(entry["dataPolicyClass"], oneOf(["operator-local", "provider-attested"])) });
  });
}

export function agentOffer(raw: unknown) {
  const body = object(raw), internet = object(body["internet"]);
  const tools = required(body["tools"], list(toolShape)), skills = required(body["skills"], list(wordShape));
  const skillsCommit = required(body["skillsCommit"], text(/^(?:[0-9a-f]{40})?$/));
  const toolEntries = rows(body["toolEntries"]).map((entry) => defined({
    id: required(entry["id"], text(toolShape)), name: required(entry["name"], label), effect: required(entry["effect"], oneOf(["read", "change"])),
    note: optional(entry["note"], label), state: optional(entry["state"], oneOf(["needs-reapproval", "unavailable"])),
  }));
  const skillEntries = rows(body["skillEntries"]).map((entry) => {
    const state = required(entry["state"], oneOf(["ready", "ready-partial", "greyed", "needs-not-stated"]));
    const reason = state === "ready" ? optional(entry["reason"], label) : required(entry["reason"], label);
    return defined({ id: required(entry["id"], text(wordShape)), name: required(entry["name"], label), state, reason,
      summary: required(entry["summary"], text(/^[^\p{Cc}]{0,300}$/u)), uses: required(entry["uses"], list(labelShape)) });
  });
  const complete = (ids: string[], entries: { id: string }[]) => {
    const seen = new Set(entries.map((entry) => entry.id));
    return ids.length === entries.length && seen.size === ids.length && new Set(ids).size === ids.length && ids.every((id) => seen.has(id));
  };
  const sealedBody = optional(body["sealedBody"], list(wordShape));
  if (!complete(tools, toolEntries) || !complete(skills, skillEntries) || (!skillsCommit && skills.length > 0)) fail();
  const hosts = (value: unknown): string[] | undefined => {
    const items = list(labelShape)(value);
    return items !== undefined && items.length <= 1000 ? items : undefined;
  };
  return defined({ tools, toolEntries, skills, skillsCommit, skillEntries, internet: defined({
    mode: required(internet["mode"], oneOf(["none", "allow-list", "full"])), hosts: optional(internet["hosts"], hosts),
  }), sealedBody });
}

export type WriteSkillState = SkillState;

/** One skill verdict from a write reply, kept only in validated safe fields. */
export interface WriteSkill { skill: string; state: WriteSkillState; reason?: string }

/** What a write did, or what its dry run would do. */
export interface WriteView { applied: boolean; revision: number; change: string; auditId?: string; skills?: WriteSkill[] }

// The coordinator's change classes (service/admin/narrowing.ts), checked against its type so the two cannot drift.
const changes = Object.keys({ same: true, narrows: true, widens: true, mixed: true } satisfies Record<ChangeClass, true>);
const auditShape = /^[A-Za-z0-9-]{1,64}$/;
const maxWriteSkillEntries = 128;
const maxDetailedSkills = 5;
const maxOverflowNameChars = 400;

function readSkillState(value: unknown): WriteSkillState | undefined {
  return SKILL_STATES.find((one) => one === value);
}

/** Optional skill verdicts from POST/PATCH: malformed or unfamiliar entries are ignored so a committed write stays OK. */
function readWriteSkills(value: unknown): WriteSkill[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const items: WriteSkill[] = [];
  for (const raw of (value as unknown[]).slice(0, maxWriteSkillEntries)) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const skill = text(wordShape)(entry["skill"]);
    const state = readSkillState(entry["state"]);
    if (skill === undefined || state === undefined || seen.has(skill)) continue;
    seen.add(skill);
    const reason = state === "greyed" ? safeSkillReason(entry["reason"]) : undefined;
    items.push(defined({ skill, state, reason }));
  }
  return items.length > 0 ? items : undefined;
}

/** Bounded, actionable notice lines for unavailable (`greyed`) skills after a save or dry run. */
export function unavailableSkillLines(skills: readonly WriteSkill[] | undefined, dryRun: boolean): string[] {
  if (skills === undefined) return [];
  const off = skills.filter((one) => one.state === "greyed");
  if (off.length === 0) return [];
  const verb = dryRun ? "will be" : "is";
  const tail = dryRun ? "The agent will answer everything else meanwhile." : "The agent answers everything else meanwhile.";
  const first = off[0];
  if (off.length === 1 && first !== undefined) {
    return [`The skill ${first.skill} ${verb} unavailable for now. ${first.reason ?? fallbackSkillReason} ${tail}`];
  }
  const lines = off.slice(0, maxDetailedSkills).map((one) => `The skill ${one.skill} ${verb} unavailable for now. ${one.reason ?? fallbackSkillReason}`);
  const rest = off.slice(maxDetailedSkills);
  if (rest.length > 0) {
    const names: string[] = [];
    let used = 0;
    for (const one of rest) {
      const add = one.skill.length + (names.length > 0 ? 2 : 0);
      if (names.length > 0 && used + add > maxOverflowNameChars) break;
      names.push(one.skill);
      used += add;
    }
    const omitted = rest.length - names.length;
    const more = omitted > 0 ? `, and ${omitted} more` : "";
    lines.push(`Also unavailable for now (${rest.length} more): ${names.join(", ")}${more}. An administrator or operator can check their needs.`);
  }
  lines.push(tail);
  return lines;
}

/** A write's answer. A dry run never applies; a real write applies with its audit row, or changed nothing (`same`). */
export function writeView(raw: unknown, dryRun: boolean): WriteView {
  const body = object(raw);
  const applied = body["ok"] === true && typeof body["applied"] === "boolean" ? body["applied"] : fail();
  const change = required(body["change"], oneOf(changes));
  if (dryRun ? applied : !applied && change !== "same") fail();
  return defined({
    applied, change, revision: required(body["revision"], count(0)),
    auditId: applied ? required(body["auditId"], text(auditShape)) : optional(body["auditId"], text(auditShape)),
    skills: readWriteSkills(body["skills"]),
  });
}
