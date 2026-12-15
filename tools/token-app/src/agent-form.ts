import { createHash, randomUUID } from "node:crypto";
import type { IHttp, IModify, IPersistence, IRead, IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";
import type { IUIKitSurface } from "@rocket.chat/apps-engine/definition/uikit";
import { agentEditFlags, agentFields, agentFlags, agentInputs, agentListFlags, completeAgent, FieldProblem, switchTools, writeProblem } from "../../../service/admin-client/agent-fields.ts";
import { agentLine, agentProblem, agentSummary } from "../../../service/admin-client/agent-state.ts";
import { agentIdProblem, agentOffer, agentOfferRoute, count, editView, fail, Malformed, object, routeList, shapes, unavailableSkillLines, writeView } from "../../../service/admin-client/agent-views.ts";
import { idsFromName } from "../../../service/admin-client/agent-name.ts";
import { MAX_ROOM_IDS, validateRoomList } from "../../../service/token-agent/room-scope.ts";
import { adminSealedBodyVersion } from "../../../service/token-agent/wire.ts";
import { adminProblem, agentFormRequest as adminRequest, type AdminCall } from "./admin-request.ts";
import { type Discarded, type EngineState, leftoverBots, provisionBot, provisioner, type ProvisionRefusal, settle } from "./bot-provisioning.ts";
import { actions, agentButton, type AgentScreen, context, firstPage, modal, plain, problemView, section, type Sign } from "./admin-view.ts";
import { addComputerControls, computerDefaults, computerErrorField, computerRefusalField, readApprovedSites } from "./computer-controls.ts";
import { parseRoomPermissions, partitionRoomIds, syncRoomMemberships, visibleBotRooms } from "./room-membership.ts";

type Form = NonNullable<AgentScreen["form"]>;
type Row = Record<string, unknown>;
type Inputs = Row & { askers: { mode: string; userIds: string[] } };
type View = IUIKitSurfaceViewParam;
type Request = (call: AdminCall) => Promise<Row>;
interface Target { form: Form; id?: string; revision?: number; roomsUnavailable?: boolean; shownRooms?: string[]; shownRoomsHash?: string }
const defaults: Inputs = { "room-mode": "channels_and_dm", "only-listed-rooms": "off", askers: { mode: "all_users", userIds: [] }, ...computerDefaults };
const initial = (value: unknown) => value === undefined ? {} : { initialValue: value };
const option = (value: string, label = value) => ({ value, text: plain(label) });
const actionId = (callback: string, key: string) => `${callback}-${key}`;

// Engine refusals name registry paths or tools. Return errors only for controls on this form.
function errorInput(code: unknown, fields: string[], create: boolean) {
  const computer = computerRefusalField(code);
  if (computer) return computer;
  if (code === "model-route-unavailable") return "model";
  if (code === "skill-needs-unmet" || code === "skill-refused") return "skills";
  if (code === "name-taken") return "name";
  if (code === "identity-mismatch") return "token";
  if (create && (code === "agent-id-reserved" || code === "agent-id-taken" || code === "agent-id-retired" || code === "already-exists")) return "id";
  if (create && (code === "identity-taken" || code === "agent-not-bot")) return "bot-user";
  const paths: Record<string, string> = {
    "agent.roomScope.roomIds": "rooms", "agent.roomScope.mode": "room-mode", "agent.roomScope.onlyListedRooms": "only-listed-rooms",
    "agent.askerScope": "askers",
    "profile.instructions": "instructions-file", "profile.name": "name",
    "profile.model": "model", "profile.tools": "tools", "profile.skills": "skills", limits: "limits",
  };
  const inputs = new Set(fields.map((name) => {
    const matched = computerErrorField(code, name);
    if (matched) return matched;
    if (code === "token-agent-registry-invalid") {
      if (name === "agent.roomScope") return "rooms";
      if (create && name === "agent.userId") return "bot-user";
      if (create && name === "agent.agentId") return "id";
      return Object.entries(paths).find(([path]) => name === path || name.startsWith(path + "."))?.[1];
    }
    if (code !== "over-offer") return;
    if (shapes.tool.test(name) && name !== "token") return "tools";
  }));
  return inputs.size === 1 ? [...inputs][0] : undefined;
}

function requester(read: IRead, http: IHttp, actor: string, token?: string): Request {
  return async (call) => {
    const answer = await adminRequest(read, http, actor, call);
    if (typeof answer === "string") throw new FieldProblem(adminProblem(answer) ?? agentProblem("reply-invalid"));
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    const { error, fields } = answer.body;
    const names = Array.isArray(fields) ? fields.filter((v): v is string => typeof v === "string" && !(token && v.includes(token))) : [];
    const errorView = new FieldProblem(writeProblem(error, names, shapes, agentProblem));
    if (call.method === "POST" || call.method === "PATCH") {
      const key = errorInput(error, names, call.method === "POST");
      if (key) errorView.field = key;
    }
    throw errorView;
  };
}

function choices(request: Request) {
  let offerPromise: Promise<ReturnType<typeof agentOffer>> | undefined;
  return {
    shapes,
    routes: async () => routeList(await request({ method: "GET", path: "/routes" })),
    offer: () => (offerPromise ??= request({ method: "GET", path: `/agents/${agentOfferRoute}` }).then(agentOffer)),
  };
}

const supportsSealedBody = (offer: { sealedBody?: readonly string[] }): boolean =>
  Boolean(offer.sealedBody?.includes(adminSealedBodyVersion));

// Never carry a document in the form. Reconstruct these values from the same revision before comparing edits.
async function current(request: Request, id: string) {
  const raw = await request({ method: "GET", path: `/agents/${id}` });
  const { view, agent } = editView(raw, id);
  if (view.source !== "admin" || view.retiring) throw new FieldProblem(agentSummary(view).slice(-1).join(""));
  if (!view.revision) throw new FieldProblem("This agent has no stored revision, so it cannot be changed or removed yet.");
  const values = await agentInputs(raw["agent"], choices(request)) as Inputs;
  return { view, agent, values, revision: view.revision };
}

// Bind missing exclusions to this opening without putting account IDs in the view.
const exclusionTag = (ids: string[], sign: Sign) => ids.length ? sign(JSON.stringify(["unresolved", ids])) : undefined;
const roomsHash = (rooms: readonly string[]): string => createHash("sha256").update(JSON.stringify([...rooms].sort())).digest("hex").slice(0, 16);
const hashShape = /^[0-9a-f]{16}$/;
const shownRooms = (visible: readonly string[], stored: readonly string[], onlyListed: boolean): string[] =>
  (onlyListed ? visible.filter((roomId) => stored.includes(roomId)) : visible).slice(0, MAX_ROOM_IDS);

// The one-step create form (ADR 0087) marks its callback; the callback is signed with the form's metadata.
const autoCreate = "create-auto-";

function frame(target: Target, sign: Sign, title: string, submit: string, missing: string[] = [], auto = false): View & { callback_id: string } {
  // Rocket.Chat keeps values by actionId across modal updates. Each opening gets new keys, even after a refusal.
  const callback = [`${auto ? autoCreate : `${target.form}-`}${randomUUID()}`, exclusionTag(missing, sign)].filter(Boolean).join("_");
  const { id, revision, roomsUnavailable, shownRooms } = target;
  const encode = (extra: Row): string => JSON.stringify({ id, revision, ...extra, tag: sign(JSON.stringify([callback, id, revision, extra])) });
  let meta = encode(roomsUnavailable ? { roomsUnavailable: true } : shownRooms !== undefined ? { r: shownRooms } : {});
  if (shownRooms !== undefined && !roomsUnavailable && meta.length > 256) meta = encode({ rh: roomsHash(shownRooms) });
  return {
    ...modal(firstPage, []), title: plain(title), callback_id: callback, notifyOnClose: false, submit_disabled: false,
    private_metadata: meta,
    close: { type: "button", actionId: "cancel", text: plain("Cancel") },
    submit: { type: "button", actionId: "save", text: plain(submit), style: target.form === "remove" ? "danger" : "primary" },
  };
}

function verified(view: IUIKitSurface, sign: Sign): Target | undefined {
  const { callback_id: callback, private_metadata: meta } = view;
  if (typeof callback !== "string" || typeof meta !== "string" || meta.length > 256) return;
  const form = callback.split("-")[0];
  try {
    const parsed = object(JSON.parse(meta));
    const { id, revision, roomsUnavailable, r, rh, tag } = parsed;
    if (Object.keys(parsed).some((key) => !["id", "revision", "roomsUnavailable", "r", "rh", "tag"].includes(key))) return;
    const flags = [roomsUnavailable !== undefined, r !== undefined, rh !== undefined].filter(Boolean).length;
    if (flags > 1) return;
    if (roomsUnavailable !== undefined && roomsUnavailable !== true) return;
    const shownRooms = r === undefined ? undefined : validateRoomList(r);
    if (r !== undefined && shownRooms === undefined) return;
    const shownRoomsHash = typeof rh === "string" && hashShape.test(rh) ? rh : undefined;
    if (rh !== undefined && shownRoomsHash === undefined) return;
    const extra: Row = roomsUnavailable ? { roomsUnavailable: true }
      : shownRooms !== undefined ? { r: shownRooms }
      : shownRoomsHash !== undefined ? { rh: shownRoomsHash } : {};
    if (tag !== sign(JSON.stringify([callback, id, revision, extra]))) return;
    if (form === "create" && id === undefined && revision === undefined && flags === 0) return { form };
    if ((form === "edit" || form === "remove") && typeof id === "string" && agentIdProblem(id) === undefined && typeof revision === "number" && count(1)(revision)) {
      return {
        form, id, revision,
        ...(roomsUnavailable ? { roomsUnavailable: true } : {}),
        ...(shownRooms !== undefined ? { shownRooms } : {}),
        ...(shownRoomsHash !== undefined ? { shownRoomsHash } : {}),
      };
    }
  } catch { return; }
}

function problem(error: unknown): string {
  if (error instanceof FieldProblem) return error.formMessage;
  if (error instanceof Malformed) return agentProblem("reply-invalid");
  return "The agents' engine is not available right now. Try again in a moment.";
}

// A deleted account may be absent even though the Apps-Engine reader types promise a user.
async function accountValue(lookup: () => Promise<{ id: string; username: string } | undefined>, key: "id" | "username", field = "people") {
  try { return (await lookup())?.[key]; } catch {
    const failure = new FieldProblem("Rocket.Chat couldn't look up an account. Try again.");
    failure.field = field;
    throw failure;
  }
}

async function selectedAccounts(read: IRead, ids: string[]) {
  const names = await Promise.all(ids.map((id) => accountValue(() => read.getUserReader().getById(id), "username")));
  return { users: names.filter(Boolean), missing: ids.filter((_, i) => !names[i]) };
}

/** The bot's username for the edit form, never its raw user id. */
async function botName(read: IRead, userId: string | undefined): Promise<string> {
  const username = userId ? await accountValue(() => read.getUserReader().getById(userId), "username").catch(() => undefined) : undefined;
  return typeof username === "string" && username ? `@${username}` : "not found";
}

// How many ids a name may try (name, name-2 ... name-10) before the admin is asked to change it.
const nameIds = 10;

export async function openForm(read: IRead, http: IHttp, actor: string, sign: Sign, form: Form, id?: string): Promise<View> {
  try {
    const request = requester(read, http, actor);
    const before = id === undefined ? undefined : await current(request, id);
    const target = { form, id, revision: before?.revision };
    if (form === "remove" && before) {
      const confirm = frame(target, sign, "Remove agent", "Remove");
      confirm.blocks = [section(`Remove agent ${agentLine(before.view)}.`), section("It stops answering at once, and its token is signed out."), section("Its ID is never used again.")];
      return confirm;
    }
    const create = form === "create", api = choices(request), values = before?.values ?? defaults;
    const [routes, offer, { users, missing }, botRooms, bot] = await Promise.all([
      api.routes(), api.offer(), selectedAccounts(read, values.askers.userIds),
      before?.view.bot ? visibleBotRooms(read, before.view.bot, actor) : Promise.resolve(undefined),
      create ? Promise.resolve("") : botName(read, before?.view.bot),
    ]);
    const storedRooms = Array.isArray(values["rooms"]) ? values["rooms"] as string[] : [];
    const openRoomsFailed = !create && botRooms !== undefined && !botRooms.ok;
    const visibleRooms = botRooms?.ok === true ? botRooms.visibleBotRoomIds : [];
    const onlyListedOn = values["only-listed-rooms"] === "on";
    const initialRooms = create ? [] : shownRooms(visibleRooms, storedRooms, onlyListedOn);
    const addedInChat = !create && onlyListedOn
      ? visibleRooms.filter((roomId) => !storedRooms.includes(roomId))
      : [];
    const canSeal = supportsSealedBody(offer);
    if (create && !canSeal) return problemView("This engine must be upgraded before agents can be created from chat.");
    if (create && await provisioner(read) !== undefined) return quickForm(sign, routes, await leftoverBots(read));
    const view = frame(
      { ...target, ...(openRoomsFailed ? { roomsUnavailable: true } : !create ? { shownRooms: initialRooms } : {}) },
      sign, create ? "Create agent" : `Edit ${id}`, create ? "Create" : "Save",
      values.askers.mode === "all_except_selected" ? missing : [],
    );
    const add = (key: string, label: string, element: Row, optional = true, hint?: string) => {
      view.blocks.push({ type: "input", blockId: key, label: plain(label), optional, ...(hint === undefined ? {} : { hint: plain(hint) }),
        element: { actionId: actionId(view.callback_id, key), placeholder: plain(label), ...element } });
    };
    const select = (key: string, label: string, options: ReturnType<typeof option>[], value = values[key], hint?: string) => {
      add(key, label, { type: "static_select", options, ...initial(value) }, false, hint);
    };
    const multi = (key: string, label: string, options: ReturnType<typeof option>[], hint?: string): boolean => {
      const selected = (values[key] ?? []) as string[];
      // Rocket.Chat preserves a selection outside the offer but renders it as a blank chip without an option.
      for (const id of selected) if (!options.some((item) => item.value === id)) {
        const name = (key === "skills" ? offer.skillEntries : offer.toolEntries).find((entry) => entry.id === id)?.name ?? id;
        options.push(option(id, `${name} (not available)`));
      }
      if (options.length) add(key, label, { type: "multi_static_select", options, initialValue: selected }, true, hint);
      return options.length > 0;
    };
    const rooms = (key: string, label: string, selectedRooms?: string[], hint?: string) => {
      add(key, label, { type: "multi_channels_select", placeholder: plain("Search channels and private groups"), max_selected_items: MAX_ROOM_IDS, initial_channels: selectedRooms ?? values[key] ?? [] }, true, hint);
    };
    const note = (text: string) => { view.blocks.push(context(text)); };
    const picked = (key: string) => new Set(Array.isArray(values[key]) ? values[key] as string[] : []);

    // Basics: what every agent needs. More settings: what most agents leave at the default.
    view.blocks.push(section("Basics"));
    if (!create) note(`ID ${id ?? ""} · Bot account ${bot}`);
    add("name", "Name", { type: "plain_text_input", placeholder: plain("For example, Help Desk"), ...initial(values["name"]) }, !create,
      create ? "People see this name. The agent's ID is made from it." : "People see this name.");
    if (create) note("To have the bot account and its token made for you, set the provisioning token in the Agent Core app's settings.");
    if (create) add("bot-user", "Bot account", { type: "users_select" }, false, "A Rocket.Chat user with the bot role. The agent answers as this account.");
    if (canSeal) {
      add("token", create ? "Bot's access token" : "Bot's access token (leave blank to keep it)",
        { type: "plain_text_input", placeholder: plain("Visible as you type. Never shown again.") }, !create,
        "The bot account's personal access token.");
    } else {
      note("Bot token replacement requires a newer engine. Other settings can still be changed.");
    }
    if (routes.length) {
      select("model", "Model", routes.map((r) => option(r.id)), values["model"], "The AI model that writes the answers.");
      // One sentence per data policy, not one per model: most servers give every model the same policy.
      const policies = new Map<string, string[]>();
      for (const r of routes) if (r.dataPolicySummary) policies.set(r.dataPolicySummary, [...policies.get(r.dataPolicySummary) ?? [], r.id]);
      for (const [summary, ids] of policies) note(ids.length === routes.length ? `How every model here handles data: ${summary}` : `How ${ids.join(", ")} ${ids.length === 1 ? "handles" : "handle"} data: ${summary}`);
    } else note("No model routes available.");
    select("askers", "Who may ask", [option("all_users", "Everyone"), option("selected_users", "Only selected people"), option("all_except_selected", "Everyone except selected people")], values.askers.mode);
    add("people", "People", { type: "multi_users_select", placeholder: plain("Search for people"), initial_users: users }, true,
      "Only for Only selected people or Everyone except selected people.");
    if (missing.length && values.askers.mode === "selected_users") note(`${missing.length} selected ${missing.length === 1 ? "person no longer has an account" : "people no longer have accounts"} and will be removed when you save.`);
    rooms("rooms", "Rooms", initialRooms, "The bot joins these rooms and answers there.");
    if (openRoomsFailed) {
      note("Rooms could not be loaded, so room changes are turned off for this save.");
    } else if (addedInChat.length > 0) {
      note(addedInChat.map((roomId) => `${botRooms?.labels.get(roomId) ?? roomId} (added in chat, not answering yet)`).join(", "));
    }

    view.blocks.push({ type: "divider" }, section("More settings"));
    note("Optional. The defaults suit most agents.");
    if (create) {
      add("id", "Agent ID", { type: "plain_text_input", placeholder: plain("Made from the name") }, true,
        "Leave blank to make it from the name. Lowercase letters, digits and hyphens. It cannot be changed later.");
    }
    select("only-listed-rooms", "Only these rooms", [
      option("off", "Off: answer in any room the bot is in"),
      option("on", "On: answer only in the rooms selected above"),
    ]);
    select("room-mode", "Where the agent answers", [
      option("channels_and_dm", "Rooms and direct messages"),
      option("channels_only", "Rooms only"),
      option("dm_only", "Direct messages only"),
    ]);
    const showState = (tool: typeof offer.toolEntries[number]) => tool.state && !(create && tool.state === "needs-reapproval");
    const toolLabel = (tool: typeof offer.toolEntries[number]) => !showState(tool) ? tool.name
      : `${tool.name} (${tool.state === "unavailable" ? "not available" : "needs approval again"})`;
    multi("tools", "Tools", offer.toolEntries.filter((t) => !switchTools.includes(t.id)).map((t) => option(t.id, toolLabel(t))));
    // Explain a tool or skill only once someone picked it; the rest are one count line.
    const pickedTools = picked("tools"), pickedSkills = picked("skills");
    for (const tool of offer.toolEntries) if (pickedTools.has(tool.id) && showState(tool) && tool.note) note(`${toolLabel(tool)}: ${tool.note}`);
    const skillLabel = (skill: typeof offer.skillEntries[number]) => skill.state === "ready-partial" ? `${skill.name} (partly available)` : skill.name;
    const skillPicker = multi("skills", "Skills", offer.skillEntries.filter((s) => s.state === "ready" || s.state === "ready-partial").map((s) => option(s.id, skillLabel(s))),
      "Leave empty to use the skills your server gives every agent.");
    for (const skill of offer.skillEntries) {
      if (pickedSkills.has(skill.id) && skill.state !== "ready") note(`${skill.name} (${skill.state === "ready-partial" ? "partly available" : "not available"}): ${skill.reason}`);
    }
    const waiting = offer.skillEntries.filter((s) => s.state !== "ready" && s.state !== "ready-partial" && !pickedSkills.has(s.id)).length;
    if (waiting > 0) note(`${waiting}${skillPicker ? " more" : ""} ${waiting === 1 ? "skill needs" : "skills need"} setup by your server operator before agents can use ${waiting === 1 ? "it" : "them"}.`);
    add("limits", "Question limits", {
      type: "plain_text_input", placeholder: plain("For example, 2,5,20"), ...initial(values["limits"]),
    }, true, "Questions at once, per hour and per day. Leave blank for the server's limits.");
    addComputerControls({
      add, select, rooms,
      section: (text) => { view.blocks.push(section(text)); },
      context: note,
    }, offer, values);
    add("instructions-file", "Instructions", { type: "plain_text_input", multiline: true, ...initial(values["instructions-file"]) }, true,
      "What this agent should do and how. Leave blank for the team's instructions.");
    return view;
  } catch (error) { return problemView(problem(error)); }
}

const roomModes = [
  option("channels_and_dm", "Rooms and direct messages"),
  option("channels_only", "Rooms only"),
  option("dm_only", "Direct messages only"),
];

/** ADR 0087: when the relay can make the bot itself, creating asks only for a name, a model and where it answers. */
function quickForm(sign: Sign, routes: ReturnType<typeof routeList>, leftovers: readonly string[]): View {
  const view = frame({ form: "create" }, sign, "Create agent", "Create", [], true);
  const add = (key: string, label: string, element: Row, optional = false) => {
    view.blocks.push({ type: "input", blockId: key, label: plain(label), optional, element: { actionId: actionId(view.callback_id, key), ...element } });
  };
  add("name", "Name", { type: "plain_text_input", placeholder: plain("For example, Support helper") });
  view.blocks.push(context("Its bot account and token are made for you. The bot's username comes from the name, such as support-helper."));
  if (routes.length) add("model", "Model", { type: "static_select", placeholder: plain("Model"), options: routes.map((r) => option(r.id, r.dataPolicySummary ? `${r.id} · ${r.dataPolicySummary}` : r.id)) });
  else view.blocks.push(context("No model routes available."));
  add("rooms", "Rooms the agent joins", { type: "multi_channels_select", placeholder: plain("Search channels and private groups"), max_selected_items: MAX_ROOM_IDS, initial_channels: [] }, true);
  add("room-mode", "Where the agent answers", { type: "static_select", options: roomModes, initialValue: defaults["room-mode"] });
  view.blocks.push(context("Everything else starts at its default. Change it with Edit once the agent exists."));
  // Earlier creates that stopped half way leave their accounts for an administrator to check (ADR 0087 section 3).
  if (leftovers.length > 0) {
    view.blocks.push(context(`Unfinished agent setups: ${leftovers.map((one) => `@${one}`).join(", ")}. Each may still hold extra access from setup. `
      + "Check that no agent uses the account before you remove or change it in Administration."));
  }
  return view;
}

const manualSetup = "For manual setup, clear Provisioning token in the Agent Core app settings, save and reopen the form.";
const refusals: Record<ProvisionRefusal, string> = {
  "name-taken": "That name is taken in Rocket.Chat. Pick another name.",
  "in-progress": "An agent with this name is being created right now. Wait a few minutes, then check /agent-admin agents.",
  "debug-logging": "Automatic setup is paused while Rocket.Chat's Log level is 2 (debug), because Rocket.Chat would write the credentials to its log. Lower the Log level under Administration, Settings, Logs. " + manualSetup,
  "provisioning-refused": "Rocket.Chat refused the provisioning token in the Agent Core app's settings. Ask an administrator to replace it. " + manualSetup,
  "provisioning-failed": "Rocket.Chat could not make the agent's bot account. Try again in a moment.",
};

const leftover = (outcome: Discarded | undefined, username: string) =>
  outcome === "deactivated" ? ` The unfinished bot account @${username} was deactivated; an administrator can delete it.`
    : outcome === "kept" ? ` The setup record for @${username} was kept. Check /agent-admin agents. If no agent uses the account, remove it under Administration, Users.` : "";

/** The engine's answer about an agent ID: only its own "agent-not-found" counts as absent. */
async function engineState(read: IRead, http: IHttp, actor: string, id: string): Promise<EngineState> {
  const answer = await adminRequest(read, http, actor, { method: "GET", path: `/agents/${id}` });
  if (typeof answer === "string") return { state: "unknown" };
  if (answer.status === 404 && answer.body["error"] === "agent-not-found") return { state: "absent" };
  if (answer.status === 409 && typeof answer.body["error"] === "string" && answer.body["error"].startsWith("agent-owned-by-")) return { state: "present" };
  if (answer.status !== 200) return { state: "unknown" };
  try {
    return { state: "present", botUserId: editView(answer.body, id).view.bot };
  } catch { return { state: "unknown" }; }
}

/**
 * The one-step create: validate the form, make the bot and its token, then create the agent through the same sealed
 * route a pasted token uses. A bot made for a create that did not land is removed again (ADR 0087 section 3).
 */
async function submitQuick(read: IRead, http: IHttp, modify: IModify | undefined, persistence: IPersistence | undefined, warn: (line: string) => void, actor: string, sign: Sign,
  { single, multi, callback }: ReturnType<typeof submitted>, retry: (message: string) => View, keep: (token: string) => void): Promise<Submitted> {
  const p = await provisioner(read);
  if (p === undefined || modify === undefined || persistence === undefined) return retry("Automatic bot creation is no longer set up. Reopen the form.");
  const name = single("name")?.trim() ?? "";
  if (name === "") return fieldError(callback, "name", "Give the agent a name.");
  // The same IDs the manual create makes from a name; the bot's username is the ID.
  const ids = idsFromName(name, nameIds).filter((one) => agentIdProblem(one) === undefined);
  if (ids.length === 0) return fieldError(callback, "name", "Use at least one letter or digit in the name.");
  const selected = multi("rooms") ?? [];
  if (validateRoomList(selected) === undefined) return fieldError(callback, "rooms", "Give up to 500 distinct room IDs.");
  const roomMode = single("room-mode") ?? String(defaults["room-mode"]);
  if (!roomModes.some((mode) => mode.value === roomMode)) return fieldError(callback, "room-mode", "Choose where the agent answers.");
  const request = requester(read, http, actor);
  const api = choices(request);
  if (!supportsSealedBody(await api.offer())) return retry("This engine must be upgraded before agents can be created from chat.");
  const input: Row = { name, "room-mode": roomMode, "only-listed-rooms": "off", rooms: [], "bot-user": "pending" };
  const model = single("model");
  if (model) input["model"] = model;
  // Every field is checked before an account is made.
  const { body } = await agentFields(ids[0] ?? "", true, input, {}, api);
  const env = { read, modify, http, persistence, p, warn, engine: (agentId: string) => engineState(read, http, actor, agentId) };
  // A name whose username is taken moves on to name-2, name-3 and so on, as the manual create does with IDs.
  let id = "", made: Awaited<ReturnType<typeof provisionBot>> = { ok: false, refusal: "name-taken" };
  for (const candidate of ids) {
    id = candidate;
    made = await provisionBot(env, { username: id, name });
    if (made.ok || made.refusal !== "name-taken") break;
  }
  if (!made.ok) {
    if (made.refusal === "name-taken") return fieldError(callback, "name", "Accounts with this name already exist. Change the name.");
    return retry(refusals[made.refusal] + leftover(made.discarded, id));
  }
  object(body["agent"])["agentId"] = id;
  keep(made.token);
  object(body["agent"])["userId"] = made.botUserId;
  body["token"] = { custody: "sealed-db", value: made.token };
  let reply: Row | undefined;
  try {
    reply = await request({ method: "POST", path: "/agents", surface: "rc-modal", sealBody: true, body: JSON.stringify(body) });
  } catch (error) {
    // A refusal or no answer: the bot goes only once the engine itself says the agent is not there.
    const outcome = await settle(env, id, made.attempt, made.botUserId, false);
    if (outcome !== "committed") {
      const message = error instanceof FieldProblem ? error.formMessage : "The engine did not confirm the agent.";
      throw new FieldProblem(message + leftover(outcome, id));
    }
  }
  if (reply !== undefined) await settle(env, id, made.attempt, made.botUserId, true);
  const lines: string[] = [];
  if (!made.rotated) lines.push("Its first password could not be replaced, likely because password changes are turned off. It is random and was never stored or shown.");
  if (selected.length > 0) {
    const permissions = parseRoomPermissions(await request({ method: "GET", path: `/agents/${id}/room-permissions` }).catch(() => undefined));
    const sync = await syncRoomMemberships(read, modify, { actorId: actor, botUserId: made.botUserId, toJoin: selected, toLeave: [], permissions });
    lines.push(...sync.failures);
  }
  lines.push(`Its bot account is @${id}.`);
  const shown = reply !== undefined ? result(reply, `Created ${id}.`, lines, sign)
    : modal(firstPage, [section(`Created ${id}.`), ...lines.map(context), actions(agentButton("Back to agents", firstPage, sign))]);
  return JSON.stringify(shown).includes(made.token) ? retry(agentProblem("reply-invalid")) : shown;
}

type Submitted = View | { errors: Record<string, string> };
const fieldError = (callback: string, key: string, message: string) => ({ errors: { [actionId(callback, key)]: message } });

const isSelection = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function submitted(view: IUIKitSurface, callback: string) {
  const state = object(view.state ?? {});
  const raw = (key: string) => object(state[key] ?? {})[actionId(callback, key)];
  const single = (key: string) => {
    const value = raw(key);
    return value === undefined || typeof value === "string" ? value : fail();
  };
  const multi = (key: string): string[] | undefined => {
    const value = raw(key);
    if (value === undefined) return;
    return isSelection(value) ? value : fail();
  };
  return { single, multi, callback };
}

const sameSelection = (left: string[], right: string[]) =>
  left.length === right.length && JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
const stale = "The agent changed since you opened it. Reopen it to review the changes.";

async function changed(read: IRead, { single, multi, callback }: ReturnType<typeof submitted>, sign: Sign, before?: Inputs) {
  const input: Row = {};
  const userId = async (name: string, field?: string) => await accountValue(() => read.getUserReader().getByUsername(name), "id", field) ?? "";
  for (const key of before ? agentEditFlags : agentFlags) {
    // Rooms and Only these rooms are reconciled with Rocket.Chat memberships in submitForm.
    if (key === "rooms" || key === "only-listed-rooms") continue;
    const was = before ? (before[key] ?? computerDefaults[key]) : defaults[key];
    let value: unknown = key === "approved-sites" ? readApprovedSites(single(key)) : agentListFlags.includes(key) ? multi(key) : single(key);
    if (key === "bot-user") value = typeof value === "string" && value ? await userId(value, key) : "";
    if (key === "askers") {
      const prior = (before ?? defaults).askers, names = multi("people"), mode = value ?? prior.mode;
      const userIds = mode === "all_users" ? [] : names ? await Promise.all(names.map((name) => userId(name))) : prior.userIds;
      if (names && mode === "all_except_selected" && mode === prior.mode) {
        const selected = new Set(userIds);
        const { missing } = await selectedAccounts(read, prior.userIds.filter((id) => !selected.has(id)));
        // If an account appeared or disappeared, the picker no longer describes the list the admin saw.
        if (exclusionTag(missing, sign) !== callback.split("_")[1]) throw new FieldProblem(stale);
        userIds.push(...missing);
      }
      if (mode === prior.mode && sameSelection(userIds, prior.userIds)) continue;
      value = { mode, userIds };
    }
    if (value === undefined || value === was || (isSelection(value) && isSelection(was) && sameSelection(value, was))) continue;
    if (was === undefined && key !== "bot-user" && (value === "" || (Array.isArray(value) && !value.length))) continue;
    input[key] = value;
  }
  return input;
}

function removals(before: Inputs, input: Row, lines: string[]) {
  const compare = (was: unknown, now: unknown, label: string) => {
    if (!Array.isArray(was) || !Array.isArray(now)) return;
    const removed = was.filter((id) => !now.includes(id)).length;
    if (removed) lines.push(`Removed ${removed} ${label}${removed === 1 ? "" : "s"}.`);
  };
  if (input["askers"]) compare(before.askers.userIds, object(input["askers"])["userIds"], "selected account");
  compare(before["rooms"], input["rooms"], "room");
  compare(before["command-rooms"], input["command-rooms"], "command room");
  compare(before["approved-sites"], input["approved-sites"], "approved site");
  compare(before["skills"], input["skills"], "skill");
  compare(before["tools"], input["tools"], "tool");
}

// Skill notices name only skills this agent itself selects, never the server's defaults the admin never saw.
function result(raw: Row, title: string, lines: string[], sign: Sign, pickedSkills: readonly string[] = []): View {
  const { revision, skills } = writeView(raw, false);
  const notices = unavailableSkillLines(skills?.filter((one) => pickedSkills.includes(one.skill)), false);
  return modal(firstPage, [
    section(title), ...lines.map(context), ...notices.map(context), context(`Revision ${revision}`), actions(agentButton("Back to agents", firstPage, sign)),
  ]);
}

/** Only a signed submit can write. Neither a stale edit nor a refusal reuses the submitted view or its state. */
export async function submitForm(read: IRead, http: IHttp, actor: string, sign: Sign, view: IUIKitSurface, modify?: IModify, persistence?: IPersistence, warn: (line: string) => void = () => undefined): Promise<Submitted | undefined> {
  const target = verified(view, sign);
  const callback = view.callback_id;
  if (!target || !callback) return;
  const { form, revision } = target;
  const retry = (message: string) => modal(firstPage, [section(message), actions(agentButton("Reopen", { ...firstPage, form, id: target.id }, sign))]);
  let token: string | undefined;
  try {
    const get = submitted(view, callback);
    const create = form === "create";
    if (create && callback.startsWith(autoCreate)) return await submitQuick(read, http, modify, persistence, warn, actor, sign, get, retry, (minted) => { token = minted; });
    // An ID typed under More settings is used as given. Otherwise create makes one from the name.
    const typedId = target.id ?? get.single("id")?.trim() ?? "";
    const name = get.single("name")?.trim() ?? "";
    if (create && typedId === "" && name === "") return fieldError(callback, "name", "Give the agent a name.");
    // A made ID the relay itself refuses (offer) is skipped, so a name like Offer goes to offer-2.
    const ids = typedId !== "" ? [typedId] : idsFromName(name, nameIds).filter((one) => agentIdProblem(one) === undefined);
    const fromName = typedId === "";
    if (ids.length === 0) return fieldError(callback, "name", "Use at least one letter or digit in the name, or set an Agent ID under More settings.");
    let id = ids[0] ?? "";
    const invalid = agentIdProblem(id);
    if (invalid) return fieldError(callback, "id", invalid === "agent-not-found" ? writeProblem("agent-id-reserved", [], shapes, agentProblem) : agentProblem(invalid));
    const rawToken = form === "remove" ? undefined : get.single("token")?.trim();
    token = rawToken === "" ? undefined : rawToken;
    const request = requester(read, http, actor, token);
    const path = create ? "/agents" : `/agents/${id}`;
    const ifMatch = revision === undefined ? undefined : `"rev-${revision}"`;
    if (form === "remove") return result(await request({ method: "DELETE", path, ifMatch, surface: "rc-modal" }), `Removed ${id}.`, [], sign);
    const before = create ? undefined : await current(request, id);
    if (before?.revision !== revision) return retry(stale);
    if (create && !token) return fieldError(callback, "token", "Paste the bot's personal access token.");
    const input = await changed(read, get, sign, before?.values);
    const pickedSkills = (Array.isArray(input["skills"]) ? input["skills"] : Array.isArray(before?.values["skills"]) ? before.values["skills"] : []) as string[];
    const submittedRooms = get.multi("rooms");
    if (submittedRooms !== undefined && validateRoomList(submittedRooms) === undefined) {
      return fieldError(callback, "rooms", "Give up to 500 distinct room IDs.");
    }
    const onlyListedRaw = get.single("only-listed-rooms");
    if (onlyListedRaw !== undefined && onlyListedRaw !== "on" && onlyListedRaw !== "off") {
      return fieldError(callback, "only-listed-rooms", "Choose on or off for Only these rooms.");
    }
    const beforeOnlyListed = before ? before.values["only-listed-rooms"] === "on" : false;
    const onlyListed = onlyListedRaw !== undefined ? onlyListedRaw === "on" : beforeOnlyListed;
    const roomMode = get.single("room-mode") ?? (before ? String(before.values["room-mode"]) : "channels_and_dm");
    const botUserId = create ? (typeof input["bot-user"] === "string" && input["bot-user"] ? input["bot-user"] : undefined) : before?.view.bot;
    const botRooms = botUserId && !target.roomsUnavailable ? await visibleBotRooms(read, botUserId, actor) : undefined;
    const roomsLoadFailed = target.roomsUnavailable === true || (botRooms !== undefined && !botRooms.ok);
    let roomsNotice: string | undefined = roomsLoadFailed ? "Rooms could not be loaded, so room changes were not saved." : undefined;
    let toJoin: string[] = [];
    let toLeave: string[] = [];
    if (create) {
      if (roomsLoadFailed) return fieldError(callback, "rooms", "Rooms could not be loaded. Try again.");
      const selected = submittedRooms ?? [];
      if (onlyListed && roomMode !== "dm_only" && selected.length === 0) {
        return fieldError(callback, "rooms", "Pick at least one room when Only these rooms is on, or choose Direct messages only.");
      }
      input["room-mode"] = roomMode;
      input["only-listed-rooms"] = onlyListed ? "on" : "off";
      input["rooms"] = onlyListed ? selected : [];
      toJoin = selected.filter((roomId) => !botRooms?.allBotRoomIds.has(roomId));
    } else if (before && !roomsLoadFailed) {
      const beforeRoomIds = Array.isArray(before.values["rooms"]) ? before.values["rooms"] as string[] : [];
      const { hidden: beforeHidden } = await partitionRoomIds(read, beforeRoomIds, botRooms?.actorRoomIds ?? new Set());
      const visibleBot = botRooms?.visibleBotRoomIds ?? [];
      const currentShown = shownRooms(visibleBot, beforeRoomIds, beforeOnlyListed);
      const shownOnOpen = target.shownRooms
        ?? (target.shownRoomsHash !== undefined && roomsHash(currentShown) === target.shownRoomsHash ? currentShown : undefined);
      if (shownOnOpen === undefined) {
        roomsNotice = "Rooms changed while this form was open. Reopen it to change rooms.";
      } else {
        const roomsChanged = submittedRooms !== undefined && !sameSelection(submittedRooms, shownOnOpen);
        if (submittedRooms !== undefined) {
          const selectedSet = new Set(submittedRooms);
          toJoin = submittedRooms.filter((roomId) => !botRooms?.allBotRoomIds.has(roomId));
          toLeave = shownOnOpen.filter((roomId) => !selectedSet.has(roomId) && botRooms?.allBotRoomIds.has(roomId) === true);
        }
        if (onlyListed) {
          if (onlyListed !== beforeOnlyListed) input["only-listed-rooms"] = "on";
          if (roomsChanged || onlyListed !== beforeOnlyListed) {
            const nextEngineRooms = [...new Set([...(submittedRooms ?? shownOnOpen), ...beforeHidden])];
            if (validateRoomList(nextEngineRooms) === undefined) return fieldError(callback, "rooms", "Give up to 500 distinct room IDs.");
            if (!sameSelection(nextEngineRooms, beforeRoomIds)) input["rooms"] = nextEngineRooms;
          }
        } else if (onlyListed !== beforeOnlyListed) {
          input["only-listed-rooms"] = "off";
          if (beforeRoomIds.length > 0) input["rooms"] = [];
        }
      }
    }
    const api = choices(request);
    const { body } = await agentFields(id, create, input, {}, api);
    const lines: string[] = [];
    if (roomsNotice !== undefined) lines.push(roomsNotice);
    if (before) {
      completeAgent(body, before.agent);
      removals(before.values, input, lines);
    }
    if (token) body["token"] = { custody: "sealed-db", value: token };
    const hasEngineWrite = Object.keys(body).length > 0;
    if (!hasEngineWrite && toJoin.length === 0 && toLeave.length === 0) {
      return retry(roomsNotice ?? "Nothing changed.");
    }
    let reply: Row | undefined;
    if (hasEngineWrite) {
      const canSeal = supportsSealedBody(await api.offer());
      if ((create || token !== undefined) && !canSeal) {
        return retry("This engine must be upgraded before setting a bot token from chat.");
      }
      if (!create) reply = await request({ method: "PATCH", path, ifMatch, surface: "rc-modal", sealBody: canSeal, body: JSON.stringify(body) });
      // A name's ID may be taken, retired or reserved: try the next one (name-2, name-3 ...), the engine's answer decides.
      for (const [n, candidate] of (create ? ids : []).entries()) {
        id = candidate;
        (body["agent"] as Row)["agentId"] = candidate;
        try {
          reply = await request({ method: "POST", path, ifMatch, surface: "rc-modal", sealBody: canSeal, body: JSON.stringify(body) });
          break;
        } catch (error) {
          if (!fromName || !(error instanceof FieldProblem) || error.field !== "id") throw error;
          if (n === ids.length - 1) {
            const taken = new FieldProblem("Agents with this name already exist. Change the name, or set an Agent ID under More settings.");
            taken.field = "name";
            throw taken;
          }
        }
      }
    }
    const permissions = botUserId && (toJoin.length > 0 || toLeave.length > 0)
      ? parseRoomPermissions(await request({ method: "GET", path: `/agents/${id}/room-permissions` }).catch(() => undefined))
      : undefined;
    const sync = botUserId && (toJoin.length > 0 || toLeave.length > 0)
      ? await syncRoomMemberships(read, modify, { actorId: actor, botUserId, toJoin, toLeave, permissions })
      : { joined: [], left: [], failures: [] };
    if (before && !input["rooms"] && sync.left.length > 0) {
      lines.push(`Removed ${sync.left.length} room${sync.left.length === 1 ? "" : "s"}.`);
    }
    lines.push(...sync.failures);
    const labels: Record<string, string> = {
      "instructions-file": "instructions", "room-mode": "room mode", "only-listed-rooms": "only these rooms",
      "command-rooms": "command rooms", "connector-workspace-approval": "approvals with connectors", "approved-sites": "approved sites", askers: "who may ask", limits: "question limits",
    };
    const fields = Object.keys(input).map((key) => labels[key] ?? key);
    if ((sync.joined.length > 0 || sync.left.length > 0) && !fields.includes("rooms")) fields.push("rooms");
    if (token) fields.push("bot token");
    const shown = reply !== undefined
      ? result(reply, create ? (fromName ? `Created ${name} (ID ${id}).` : `Created ${id}.`) : `Saved ${id}. Changed: ${fields.join(", ")}.`, lines, sign, pickedSkills)
      : modal(firstPage, [
        section(fields.length > 0 ? `Saved ${id}. Changed: ${fields.join(", ")}.` : `Saved ${id}.`),
        ...lines.map(context), context(`Revision ${before?.revision ?? 0}`), actions(agentButton("Back to agents", firstPage, sign)),
      ]);
    if (token && JSON.stringify(shown).includes(token)) return retry(agentProblem("reply-invalid"));
    return shown;
  } catch (error) {
    const message = problem(error);
    if (token && message.includes(token)) return retry("The engine refused the agent change.");
    if (error instanceof FieldProblem && error.field) {
      const blocks: unknown = view.blocks;
      if (!Array.isArray(blocks) || blocks.length === 0) return fieldError(callback, error.field, message);
      const hasBlock = (key: string) => blocks.some((entry: unknown) => typeof entry === "object" && entry !== null && (entry as Row)["blockId"] === key);
      const key = hasBlock(error.field) ? error.field : error.field === "approved-sites" && hasBlock("internet") ? "internet" : undefined;
      if (key) return fieldError(callback, key, message);
    }
    return retry(message);
  }
}
