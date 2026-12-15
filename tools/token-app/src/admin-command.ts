import type { IHttp, IModify, IPersistence, IRead, IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";
import type { ISlashCommand } from "@rocket.chat/apps-engine/definition/slashcommands";
import type { IUIKitBlockIncomingInteraction } from "@rocket.chat/apps-engine/definition/uikit/UIKitIncomingInteractionTypes";
import type { IUser } from "@rocket.chat/apps-engine/definition/users";
import { agentProblem } from "../../../service/admin-client/agent-state.ts";
import { agentDetail, agentIdProblem, agentList, Malformed } from "../../../service/admin-client/agent-views.ts";
import { relayAdministrator } from "../../../service/token-agent/wire.ts";
import { adminProblem, adminRequest, navigationSigner } from "./admin-request.ts";
import { agentActionId, agentDestination, agentsView, agentView, firstPage, homeView, plain, problemView, type AgentScreen, type ViewState, viewState, votesLimit, votesView } from "./admin-view.ts";
import { openForm, submitForm } from "./agent-form.ts";
import { connectorsFor, isConnectorAction } from "./connector-views.ts";
import { isLessonAction, lessonsAction } from "./lesson-views.ts";
import { modelsAction, openModels, submitModelForm } from "./model-flow.ts";
import { isModelAction, isModelCallback } from "./model-views.ts";
import type { IUIKitResponse, UIKitViewSubmitInteractionContext } from "@rocket.chat/apps-engine/definition/uikit";
import { accountFacts } from "./asker-roles.ts";
import { notify } from "./relay.ts";

// `/<command>-admin` (ADR 0079 Phase 2): a workspace administrator's door to the engine's admin listener from
// Rocket.Chat. The app reads the person's account live and goes no further unless relayAdministrator holds for it, the
// same rule the engine applies to a relay app write; anyone else gets one private notice and no view, and nothing is
// sent. Each view comes from a signed request made for that person (admin-request.ts) and opens with
// openSurfaceView; a button in it replaces it in place with updateSurfaceView, echoing the host's view id. Views never
// stack. Refusals and failures are private notices with parseUrls false (relay.ts notify), or, inside an open view, a
// view that says the same fixed sentence.

const unavailable = "The agents' engine is not available right now. Try again in a moment.";

/** The admin command's name for a relay packaged under `base`, such as agent-admin or agent-token-admin. */
export const adminCommandName = (base: string): string => `${base}-admin`;

async function isAdministrator(read: IRead, userId: string): Promise<boolean> {
  // A read that fails is no answer, and no answer is no.
  try {
    const user: unknown = await read.getUserReader().getById(userId);
    const facts = user === undefined || user === null || (user as { id?: unknown }).id !== userId ? undefined : accountFacts(user);
    return facts !== undefined && relayAdministrator(facts);
  } catch {
    return false;
  }
}

/** The view for a state, from one signed admin read for the actor, or the sentence that says why there is none. */
async function viewFor(read: IRead, http: IHttp, adminCommand: string, actorId: string, state: ViewState): Promise<IUIKitSurfaceViewParam | string> {
  const answer = await adminRequest(read, http, actorId, state.screen === "home" ? { method: "GET", path: "/overview" }
    : { method: "GET", path: "/quality/votes", query: { limit: String(votesLimit(state.page)) } });
  const problem = adminProblem(answer);
  if (problem !== undefined || typeof answer === "string") return problem ?? unavailable;
  return (state.screen === "home" ? homeView(adminCommand, answer.body) : votesView(state, answer.body)) ?? unavailable;
}

async function agentsFor(read: IRead, http: IHttp, actorId: string, destination: { id?: string; value?: unknown; form?: AgentScreen["form"] }): Promise<IUIKitSurfaceViewParam | string> {
  const sign = await navigationSigner(read, actorId);
  if (sign === undefined) return adminProblem("off") ?? unavailable;
  const state = destination.id === undefined && destination.form === undefined ? agentDestination(destination.value, sign) : { ...firstPage, id: destination.id, form: destination.form };
  const { id } = state;
  const problem = id === undefined ? undefined : agentIdProblem(id);
  if (problem !== undefined) return agentProblem(problem);
  if (state.form) return openForm(read, http, actorId, sign, state.form, id);
  const answer = await adminRequest(read, http, actorId, { method: "GET", path: id === undefined ? "/agents" : `/agents/${id}` });
  if (typeof answer === "string") return adminProblem(answer) ?? unavailable;
  if (answer.status < 200 || answer.status >= 300) {
    const code = answer.body["error"];
    if (code === "unauthorized" || code === "signin-throttled") return adminProblem(answer) ?? agentProblem(code);
    return agentProblem(code);
  }
  try {
    return id === undefined ? agentsView(state, agentList(answer.body), sign) : agentView(state, agentDetail(answer.body, id), sign);
  } catch (error) {
    if (error instanceof Malformed) return agentProblem("reply-invalid");
    throw error;
  }
}

export class AdminCommand implements ISlashCommand {
  public command: string;
  public i18nParamsExample = "admin_params";
  public i18nDescription = "admin_description";
  public providesPreview = false;

  /** `base` is the relay's own command; this one is adminCommandName(base). */
  public constructor(base: string) {
    this.command = adminCommandName(base);
  }

  public async executor(...[context, read, modify, http]: Parameters<ISlashCommand["executor"]>): Promise<void> {
    const user = context.getSender(), room = context.getRoom();
    const say = (text: string): Promise<void> => notify(read, modify, user, room, text);
    if (!(await isAdministrator(read, user.id))) return say(`Only a workspace administrator can use /${this.command}.`);
    const words = context.getArguments().filter((word) => word !== "");
    const group = words[0]?.toLowerCase();
    const verb = words[1]?.toLowerCase();
    const form = words.length === 2 && verb === "create" ? verb : words.length === 3 && (verb === "edit" || verb === "remove") ? verb : undefined;
    const screen = words.length === 0 ? "home"
      : words.length === 1 && group === "votes" ? "votes"
      : words.length === 1 && group === "models" ? "models"
      : group === "connectors" && words.length <= 2 ? "connectors"
      : group === "agents" && (words.length <= 2 || form !== undefined) ? "agents"
      : undefined;
    if (screen === undefined) return say(`Type /${this.command} for the admin view, /${this.command} agents [id | create | edit <id> | remove <id>] to manage agents, /${this.command} connectors [id] to browse connector options, /${this.command} models to manage models, or /${this.command} votes for the thumbs-down queue.`);
    const triggerId = context.getTriggerId();
    if (triggerId === undefined || triggerId === "") return say(unavailable);
    const view = screen === "agents" ? await agentsFor(read, http, user.id, { form, id: form ? words[2] : words[1] })
      : screen === "connectors" ? await connectorsFor(read, http, this.command, user.id, words[1] === undefined ? {} : { id: words[1] })
      : screen === "models" ? await openModels(read, http, user.id)
      : await viewFor(read, http, this.command, user.id, { v: 1, screen, page: 0 });
    if (typeof view === "string") return say(view);
    await modify.getUiController().openSurfaceView(view, { triggerId }, user);
  }
}

/**
 * A click on an admin view's button: the state its value names, read again for the clicker and shown in place of the
 * view it came from. Only a click from an open view can change it. Invalid agent navigation returns to the first page.
 */
export async function adminAction(data: IUIKitBlockIncomingInteraction, read: IRead, http: IHttp, modify: IModify, adminCommand: string): Promise<void> {
  const modelClick = isModelAction(data.actionId);
  const connectorClick = isConnectorAction(data.actionId);
  const lessonClick = isLessonAction(data.actionId);
  const state = data.actionId === agentActionId || connectorClick || modelClick || lessonClick ? undefined : viewState(data.value);
  const container = data.container as { type?: unknown; id?: unknown } | undefined;
  if ((data.actionId !== agentActionId && !connectorClick && !modelClick && !lessonClick && state === undefined) || container?.type !== "view" || typeof container.id !== "string" || container.id === "") return;
  const user: IUser = data.user;
  const shown = !(await isAdministrator(read, user.id)) ? `Only a workspace administrator can use /${adminCommand}.`
    : connectorClick ? await connectorsFor(read, http, adminCommand, user.id, data.value === undefined ? {} : { value: data.value })
    : modelClick ? await modelsAction(data, read, http, user.id)
    : lessonClick ? await lessonsAction(data, read, http, user.id)
    : state === undefined ? await agentsFor(read, http, user.id, { value: data.value })
    : await viewFor(read, http, adminCommand, user.id, state);
  const view = typeof shown === "string" ? problemView(shown) : shown;
  // A click brings the view's id and no hash, so the update echoes the id alone.
  await modify.getUiController().updateSurfaceView({ ...view, id: container.id }, { triggerId: data.triggerId }, user);
}

/** A submit needs a modal.update response. A plain success would close the result the administrator just opened. */
export async function adminSubmit(context: UIKitViewSubmitInteractionContext, read: IRead, http: IHttp, command: string, modify?: IModify, persistence?: IPersistence, warn?: (line: string) => void): Promise<IUIKitResponse> {
  const { view, user } = context.getInteractionData();
  const responder = context.getInteractionResponder();
  // The client merges updates. Retire the previous form's submit button on terminal screens; keep it on multi-step next views.
  const replace = (next: IUIKitSurfaceViewParam) => responder.updateModalViewResponse(
    next.submit !== undefined
      ? { ...next, id: view.id, hash: view.hash, notifyOnClose: false }
      : {
        ...next, id: view.id, hash: view.hash, submit_disabled: true, notifyOnClose: false,
        submit: { type: "button", actionId: "submitted", text: plain("Submitted") },
      },
  );
  if (!(await isAdministrator(read, user.id))) return replace(problemView(`Only a workspace administrator can use /${command}.`));
  const sign = await navigationSigner(read, user.id);
  if (!sign) return replace(problemView(adminProblem("off") ?? unavailable));
  const shown = isModelCallback(view.callback_id)
    ? (await submitModelForm(read, http, user.id, sign, view) ?? await openModels(read, http, user.id))
    : (await submitForm(read, http, user.id, sign, view, modify, persistence, warn) ?? await agentsFor(read, http, user.id, {}));
  if (typeof shown === "string") return replace(problemView(shown));
  if ("errors" in shown) return responder.viewErrorResponse({ viewId: view.id, errors: shown.errors });
  return replace(shown);
}
