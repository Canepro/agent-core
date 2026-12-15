import { App } from "@rocket.chat/apps-engine/definition/App";
import type { IConfigurationExtend } from "@rocket.chat/apps-engine/definition/accessors";
import { ApiSecurity, ApiVisibility } from "@rocket.chat/apps-engine/definition/api";
import { SettingType } from "@rocket.chat/apps-engine/definition/settings";
import type { ISlashCommand, SlashCommandContext } from "@rocket.chat/apps-engine/definition/slashcommands";
import type { IUIKitInteractionHandler, IUIKitResponse } from "@rocket.chat/apps-engine/definition/uikit";
import { command, shortcuts } from "./command.ts";
import { aliasPattern, approvalActionId, type ForwardResult, forward, type Hint, lessonUndoActionId, noticeFor, notify, parseApprovalValue, parseLessonUndoValue, parseRetryValue, parseSignInLinkValue, parseVoteValue, personalAllowActionId, personalDisconnectActionId, personalShareActionId, retryActionId, routes, sendToEngine, settingIds, signInLinkActionId, statusFor, voteActionId, voteNotice } from "./relay.ts";
import { oauthCallbackEndpoint } from "./oauth.ts";
import { adminAction, AdminCommand, adminCommandName, adminSubmit } from "./admin-command.ts";
import { adminActionId, agentActionId } from "./admin-view.ts";
import { isConnectorAction } from "./connector-views.ts";
import { isLessonAction } from "./lesson-views.ts";
import { isModelAction } from "./model-views.ts";
import { askerRolesEndpoint } from "./asker-roles.ts";
import { provisioningSettingIds } from "./bot-provisioning.ts";
import { entryCheckEndpoint } from "./entry-check.ts";
import { formatRoomHint, notifyEndpoint } from "./notify.ts";
import { statusNotice } from "./status-view.ts";
import { retryStripLessonUndo, stripRetry, updateEndpoint } from "./update.ts";

// The token agents' relay: what a bot user with a token cannot do alone
// (spike rows 6 to 8), for every agent its engine runs. One slash command,
// `/agent <name> <question>` (or the name it was packaged with,
// src/command.ts), any fixed shortcuts packaged with it (`/qa <question>`
// asks the agent named `qa`), the Retry and thumbs buttons on each agent's answers,
// private notices when they are refused, and the signed POST /update that
// changes an agent's own answer in place (update.ts), the signed POST
// /notify that tells a person where an agent works when it does not answer in
// their room (notify.ts), and the signed POST /asker-roles that gives the
// engine a person's roles, type and whether they are active, which its bot
// token cannot read (asker-roles.ts). The engine resolves a
// typed name against the agents it runs now, so a new agent needs no setting
// here; routes_json only overrides a name. `/agent <name> status`, the word
// status alone, asks the engine for the agent's status instead of a turn, and
// the answer comes back as a private notice (status-view.ts, ADR 0076). No
// seats, pairings, roster or stamps; the only room reads are the names a room
// hint shows (notify.ts). `/agent-admin` (admin-command.ts) opens a workspace
// administrator's views of the engine's admin listener, signed with the app's
// admin secret.

export class RelayCommand implements ISlashCommand {
  public command: string;
  public i18nParamsExample: string;
  public i18nDescription: string;
  public providesPreview = false;
  private readonly fixed: string | undefined;

  /** `/command <name> <question>`, or with `fixed`, a shortcut whose whole text goes to the agent named `fixed`. */
  public constructor(command: string, fixed?: string) {
    this.command = command;
    this.fixed = fixed;
    this.i18nParamsExample = fixed === undefined ? "command_params" : "shortcut_params";
    this.i18nDescription = fixed === undefined ? "command_description" : "shortcut_description";
  }

  public async executor(...[context, read, modify, http]: Parameters<ISlashCommand["executor"]>): Promise<void> {
    const { room, user, alias, text, threadId } = slashFacts(context, this.fixed);
    const routed = await routes(read);
    // An override names the agent; any other name goes to the engine as typed, which resolves it.
    const agentId = routed === "unavailable" ? undefined : routed.get(alias) ?? alias;
    const result: ForwardResult = agentId === undefined ? { outcome: "unavailable" } : alias === "" || !aliasPattern.test(agentId) ? { outcome: "unknown-agent" } : text === "" ? { outcome: "empty" }
      : text.toLowerCase() === "status" ? await statusFor(read, http, agentId, room, user)
      : await forward(read, http, { kind: "slash", agentId, roomId: room.id, ...(threadId === undefined ? {} : { threadId }), userId: user.id, username: user.username, text });
    // A status answer that is not one the engine may send gets the unavailable notice, never its text.
    const notice = await roomHintFor(read, result, user.id, room.type) ?? (result.outcome === "status" ? statusNotice(result.status) ?? noticeFor("unavailable") : noticeFor(result.outcome));
    if (notice !== undefined) await notify(read, modify, user, room, notice);
  }
}

const hintedRefusals = new Set(["room-not-listed", "room-not-joined", "room-type"]);

/**
 * The room hint line for a room refusal the engine sent a hint with, in a channel, group or DM, and for a DM asker who
 * belongs to none of the agent's rooms (asker-no-allowed-room); otherwise undefined. With nowhere to name, the line
 * is its opening alone, never a private room's name.
 */
async function roomHintFor(read: Parameters<ISlashCommand["executor"]>[1], result: ForwardResult, userId: string, roomType: string): Promise<string | undefined> {
  const { hint, botUserId }: { hint?: Hint; botUserId?: string } = result;
  const hinted = (hintedRefusals.has(result.outcome) && !(roomType === "d" && result.outcome === "room-not-joined")) || (result.outcome === "asker-no-allowed-room" && roomType === "d");
  if (!hinted || (roomType !== "c" && roomType !== "p" && roomType !== "d") || hint === undefined || botUserId === undefined) return undefined;
  // A hint that cannot be read falls back to the generic room notice.
  try { return await formatRoomHint(read, { userId, botUserId, ...hint }); } catch { return undefined; }
}

function slashFacts(context: SlashCommandContext, fixed: string | undefined) {
  // Outside a thread Rocket.Chat gives no undefined despite the declared type; only a non-empty string is a thread.
  const thread: unknown = context.getThreadId();
  const given = context.getArguments().filter((word) => word !== "");
  const [alias = "", ...words] = fixed === undefined ? given : [fixed, ...given];
  // `/agent @scout-bot ...` names the agent by its username: one leading @ is dropped.
  return { room: context.getRoom(), user: context.getSender(), alias: alias.replace(/^@/, "").toLowerCase(), text: words.join(" ").trim(), threadId: typeof thread === "string" && thread !== "" ? thread : undefined };
}

export class TokenRelayApp extends App implements IUIKitInteractionHandler {
  protected override async extendConfiguration(configuration: IConfigurationExtend): Promise<void> {
    await configuration.settings.provideSetting({ id: settingIds.engineUrl, type: SettingType.STRING, packageValue: "", required: true, public: false, i18nLabel: "engine_url_label", i18nDescription: "engine_url_description" });
    await configuration.settings.provideSetting({ id: settingIds.relaySecret, type: SettingType.PASSWORD, packageValue: "", required: true, public: false, i18nLabel: "relay_secret_label", i18nDescription: "relay_secret_description" });
    await configuration.settings.provideSetting({ id: settingIds.routes, type: SettingType.STRING, packageValue: "{}", required: false, public: false, i18nLabel: "routes_json_label", i18nDescription: "routes_json_description" });
    // The admin command's two settings (admin-request.ts): optional, and the command says it is not set up without them.
    await configuration.settings.provideSetting({ id: settingIds.adminUrl, type: SettingType.STRING, packageValue: "", required: false, public: false, i18nLabel: "admin_url_label", i18nDescription: "admin_url_description" });
    await configuration.settings.provideSetting({ id: settingIds.adminSecret, type: SettingType.PASSWORD, packageValue: "", required: false, public: false, i18nLabel: "admin_secret_label", i18nDescription: "admin_secret_description" });
    // Automatic bot accounts for agents created in /agent-admin (bot-provisioning.ts, ADR 0087): optional, both or neither.
    await configuration.settings.provideSetting({ id: provisioningSettingIds.userId, type: SettingType.STRING, packageValue: "", required: false, public: false, i18nLabel: "provisioning_user_id_label", i18nDescription: "provisioning_user_id_description" });
    await configuration.settings.provideSetting({ id: provisioningSettingIds.token, type: SettingType.PASSWORD, packageValue: "", required: false, public: false, i18nLabel: "provisioning_token_label", i18nDescription: "provisioning_token_description" });
    // POST /update, POST /notify, POST /asker-roles and GET and POST /oauth-callback first: another app may already own
    // a command name, and a refused command must not take the routes or the other commands with it.
    const logger = () => this.getLogger();
    await configuration.api.provideApi({ visibility: ApiVisibility.PUBLIC, security: ApiSecurity.UNSECURE, endpoints: [updateEndpoint(logger), notifyEndpoint(logger), askerRolesEndpoint(logger), oauthCallbackEndpoint(logger), entryCheckEndpoint(logger)] });
    for (const relay of [new RelayCommand(command), ...shortcuts.map((shortcut) => new RelayCommand(shortcut, shortcut)), new AdminCommand(command)]) {
      try {
        await configuration.slashCommands.provideSlashCommand(relay);
      } catch {
        // The name is a validated packaging flag; the error text is never logged.
        this.getLogger().warn(`token-relay: /${relay.command} could not be registered and was skipped; another app may own it`);
      }
    }
  }

  public executeViewSubmitHandler(...[context, read, http, persistence, modify]: Parameters<NonNullable<IUIKitInteractionHandler["executeViewSubmitHandler"]>>): Promise<IUIKitResponse> {
    return adminSubmit(context, read, http, adminCommandName(command), modify, persistence, (line) => { this.getLogger().warn(line); }).catch(() => context.getInteractionResponder().errorResponse());
  }

  /** Answers the click at once; the forward, any private notice and, after a taken Retry, the Retry row's removal follow. */
  public executeBlockActionHandler(...[context, read, http, , modify]: Parameters<NonNullable<IUIKitInteractionHandler["executeBlockActionHandler"]>>): Promise<IUIKitResponse> {
    const data = context.getInteractionData();
    // An admin view's button or interactive control: answered once the view it came from is replaced, inside the click's trigger window.
    if (data.actionId === adminActionId || data.actionId === agentActionId || isConnectorAction(data.actionId) || isModelAction(data.actionId) || isLessonAction(data.actionId)) {
      return adminAction(data, read, http, modify, adminCommandName(command))
        .catch(() => { this.getLogger().error("token-relay: an admin view could not be updated"); })
        .then(() => context.getInteractionResponder().successResponse());
    }
    const { room, user } = data;
    // The button on an answer names that answer: a value for another message is refused.
    const clicked = data.message?.id;
    const own = <T extends { replyId: string }>(target: T | undefined): T | undefined => target !== undefined && (clicked === undefined || clicked === target.replyId) ? target : undefined;
    const retry = data.actionId === retryActionId ? own(parseRetryValue(data.value)) : undefined;
    const vote = data.actionId === voteActionId ? own(parseVoteValue(data.value)) : undefined;
    // An approval card's button names its action; the card is the clicked message, which the engine checks it is on.
    const parsed = data.actionId === approvalActionId ? parseApprovalValue(data.value) : undefined;
    const approval = parsed !== undefined && clicked !== undefined ? { ...parsed, replyId: clicked } : undefined;
    // The engine checks that this person received the clicked card in this room.
    const allow = data.actionId === personalAllowActionId;
    const disconnect = data.actionId === personalDisconnectActionId;
    const share = data.actionId === personalShareActionId;
    const link = share || allow || disconnect || data.actionId === signInLinkActionId ? parseSignInLinkValue(data.value) : undefined;
    if (link !== undefined && room !== undefined && clicked !== undefined) {
      const card = { agentId: link.agentId, roomId: room.id, replyId: clicked, userId: user.id };
      void sendToEngine(read, http, share ? { kind: "personal-share", ...card, shareId: link.registrationId }
        : disconnect ? { kind: "personal-disconnect", ...card, ...link }
        : allow ? { kind: "personal-allow", ...card, ...link } : { kind: "signin-link", ...card, ...link, username: user.username })
        .then(async (sent) => {
          const answer = sent?.statusCode === 200 ? sent.answer : undefined;
          if (disconnect) return notify(read, modify, user, room, answer?.["outcome"] === "accepted"
            ? "Disconnected for all agents." : 'Could not confirm the disconnect. Send "my connections" in a direct message to check.');
          if (allow && answer?.["outcome"] === "already-allowed") return notify(read, modify, user, room, "This agent can already use your sign-in for this connector.");
          if (answer?.["outcome"] === "accepted") {
            if (allow) await notify(read, modify, user, room, "Allowed. This agent can now use your sign-in for this connector.");
            return;
          }
          await notify(read, modify, user, room, noticeFor(!share && !allow && answer?.["reason"] === "not-requester" ? "signin-not-yours" : "unavailable") ?? "");
        })
        .catch(() => { this.getLogger().error("token-relay: a sign-in card could not be handled"); });
      return Promise.resolve(context.getInteractionResponder().successResponse());
    }
    if (room === undefined || (data.actionId !== retryActionId && data.actionId !== voteActionId && data.actionId !== approvalActionId && data.actionId !== lessonUndoActionId)) return Promise.resolve(context.getInteractionResponder().successResponse());
    const lessonUndoParsed = data.actionId === lessonUndoActionId ? parseLessonUndoValue(data.value) : undefined;
    const lessonUndo = lessonUndoParsed !== undefined && clicked !== undefined ? { ...lessonUndoParsed, replyId: clicked } : undefined;
    const target = retry ?? vote ?? approval ?? lessonUndo;
    // A button value names an agent, never an address: the engine refuses one it does not run.
    const forwarded = (): Promise<ForwardResult> => {
      if (target === undefined) return Promise.resolve({ outcome: "unknown-answer" });
      const event = { agentId: target.agentId, roomId: room.id, replyId: target.replyId, userId: user.id, username: user.username };
      if (lessonUndo !== undefined) return forward(read, http, { kind: "lesson-undo", lessonId: lessonUndo.lessonId, ...event });
      if (approval !== undefined) return forward(read, http, { kind: "approval", decision: approval.decision, actionId: approval.actionId, ...event });
      return vote !== undefined ? forward(read, http, { kind: "vote", vote: vote.vote, ...event }) : forward(read, http, { kind: "retry", ...event });
    };
    // A taken vote's note goes in the answer's thread, where the person clicked, and only when that answer is in the
    // click's room: a refused click may name another room's message, so its notice never carries that thread.
    const thread: unknown = data.message?.threadId;
    const messageRoom: unknown = (data.message?.room as { id?: unknown } | undefined)?.id;
    const sameRoom = messageRoom === room.id;
    const replyThread = (outcome: string): string | undefined => (vote !== undefined || lessonUndo !== undefined) && outcome === "accepted" && sameRoom && typeof thread === "string" && thread !== "" ? thread : undefined;
    void forwarded()
      .then(async ({ outcome, botUserId, recorded }) => {
        // The engine names the bot that wrote the answer; update.ts still checks that bot wrote it and holds the bot role.
        if (retry !== undefined && clicked !== undefined && botUserId !== undefined && (outcome === "accepted" || outcome === "duplicate")) await stripRetry(read, modify, clicked, botUserId, room.id);
        const unknown = outcome === "unknown-answer" || outcome === "unknown-agent";
        // A taken vote or lesson undo is told back to the clicker alone, so a click never looks ignored.
        const notice = vote !== undefined && outcome === "accepted" ? voteNotice(vote.vote, recorded)
          : lessonUndo !== undefined && outcome === "accepted" ? "Undone. Removed from this channel's lessons."
          : noticeFor(unknown && vote !== undefined ? "vote-unknown" : unknown && approval !== undefined ? "unknown-approval" : unknown && lessonUndo !== undefined ? "lesson-not-found" : outcome);
        if (lessonUndo !== undefined) {
          // Acknowledge deletion independently of the message update, and retry the update so transient errors converge.
          const notified = notice === undefined ? Promise.resolve() : notify(read, modify, user, room, notice, replyThread(outcome))
            .catch(() => { this.getLogger().error("token-relay: could not send lesson-undo notice"); });
          const stripped = clicked !== undefined && botUserId !== undefined && (outcome === "accepted" || outcome === "lesson-not-found")
            ? retryStripLessonUndo(read, modify, clicked, botUserId, room.id).then((ok) => {
              if (!ok) this.getLogger().error("token-relay: could not remove lesson-undo button");
            })
            : Promise.resolve();
          await Promise.all([notified, stripped]);
          return;
        }
        if (notice !== undefined) await notify(read, modify, user, room, notice, replyThread(outcome));
      })
      .catch(() => { this.getLogger().error("token-relay: a click could not be forwarded"); });
    return Promise.resolve(context.getInteractionResponder().successResponse());
  }
}
