import type { IHttp, IRead, IUIKitSurfaceViewParam } from "@rocket.chat/apps-engine/definition/accessors";
import type { IUIKitBlockIncomingInteraction } from "@rocket.chat/apps-engine/definition/uikit/UIKitIncomingInteractionTypes";
import { idShape } from "../../../service/admin-client/agent-views.ts";
import { adminProblem, adminRequest, navigationSigner } from "./admin-request.ts";
import { actions, agentButton, context, firstPage, homeButton, lessonActionId, modal, pageSize, problemView, section, type Sign, signedButton, verifySignedState } from "./admin-view.ts";

// Per-agent lessons modal inside `/agent-admin agents <id>` (ADR 0084): lists
// agent-wide, channel, and personal lessons, previews the full text before
// promoting a channel or personal lesson to all rooms (?dryRun=true), and
// deletes lessons with If-Match revision checks. All strings from the engine
// render as plain_text (emoji: false), never mrkdwn.

export const isLessonAction = (actionId: string): boolean => actionId === lessonActionId;

const uuidShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scopes = ["agent", "room", "person"] as const;
type LessonScope = (typeof scopes)[number];

interface LessonRow {
  lessonId: string;
  scope: LessonScope;
  roomId: string | null;
  text: string;
  taintPersonal: boolean;
  revision: number;
}

export interface LessonState {
  v: 1;
  op: "list" | "preview" | "promote" | "delete";
  agentId: string;
  page: number;
  lessonId?: string;
  rev?: number;
}

function parseLessonRow(raw: unknown): LessonRow | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r["lessonId"] !== "string" || !uuidShape.test(r["lessonId"])) return undefined;
  if (typeof r["scope"] !== "string" || !(scopes as readonly string[]).includes(r["scope"])) return undefined;
  if (r["roomId"] !== null && typeof r["roomId"] !== "string") return undefined;
  if (typeof r["text"] !== "string" || r["text"] === "") return undefined;
  if (typeof r["revision"] !== "number" || !Number.isSafeInteger(r["revision"]) || r["revision"] < 1) return undefined;
  return {
    lessonId: r["lessonId"],
    scope: r["scope"] as LessonScope,
    roomId: r["roomId"],
    text: r["text"],
    taintPersonal: r["taintPersonal"] === true,
    revision: r["revision"],
  };
}

const lessonButton = (text: string, state: LessonState, sign: Sign) => signedButton(text, lessonActionId, state, sign);

function parseState(value: unknown, sign: Sign): LessonState | undefined {
  const state = verifySignedState(value, 400, sign) as Partial<Record<keyof LessonState, unknown>> | undefined;
  if (state?.v !== 1 || typeof state.agentId !== "string" || !idShape.test(state.agentId)) return undefined;
  if (state.op !== "list" && state.op !== "preview" && state.op !== "promote" && state.op !== "delete") return undefined;
  if (typeof state.page !== "number" || !Number.isSafeInteger(state.page) || state.page < 0 || state.page > 49) return undefined;
  if (state.op !== "list") {
    if (typeof state.lessonId !== "string" || !uuidShape.test(state.lessonId)) return undefined;
    if (typeof state.rev !== "number" || !Number.isSafeInteger(state.rev) || state.rev < 1) return undefined;
  }
  return state as LessonState;
}

const scopeLabel = (row: LessonRow): string =>
  row.scope === "agent" ? "All rooms" : row.scope === "room" ? `Channel ${row.roomId ?? ""}` : "Personal (DM)";

const lessonErrorText = (code: unknown): string => {
  if (code === "lesson-tainted-personal") return "This lesson came from personal connector data and cannot be shared across rooms.";
  if (code === "lesson-already-shared") return "This lesson already applies to all rooms.";
  if (code === "lesson-not-found") return "That lesson was already removed.";
  if (code === "revision-conflict") return "That lesson changed meanwhile. Open the list again to see the latest version.";
  return "That lesson could not be updated. Try again in a moment.";
};

async function listLessonsView(
  read: IRead,
  http: IHttp,
  actorId: string,
  agentId: string,
  page: number,
  sign: Sign,
  notice?: string,
): Promise<IUIKitSurfaceViewParam | string> {
  const answer = await adminRequest(read, http, actorId, { method: "GET", path: `/agents/${agentId}/lessons`, query: { scope: "all", limit: "200" } });
  const problem = adminProblem(answer);
  if (problem !== undefined || typeof answer === "string") return problem ?? "Could not load lessons.";
  const items = answer.body["items"];
  if (!Array.isArray(items)) return "Could not read the lessons list from the engine.";
  const rows = items.map(parseLessonRow);
  if (rows.some((row) => row === undefined)) return "Could not read the lessons list from the engine.";
  const all = rows as LessonRow[];
  const safePage = page * pageSize < all.length ? page : 0;
  const from = safePage * pageSize;
  const shown = all.slice(from, from + pageSize);
  const moves = [agentButton("Back to agent", { ...firstPage, id: agentId }, sign), homeButton("Overview")];
  if (from > 0) moves.push(lessonButton("Previous", { v: 1, op: "list", agentId, page: safePage - 1 }, sign));
  if (from + pageSize < all.length) moves.push(lessonButton("Next", { v: 1, op: "list", agentId, page: safePage + 1 }, sign));
  const blocks: Record<string, unknown>[] = [
    ...(notice === undefined ? [] : [context(notice)]),
    context(all.length === 0 ? `No lessons saved for ${agentId}.` : `Lessons for ${agentId} (${from + 1} to ${from + shown.length} of ${all.length})`),
    ...shown.flatMap((row) => {
      const buttons = [
        ...(row.scope !== "agent" && !row.taintPersonal
          ? [lessonButton("Promote to all rooms", { v: 1, op: "preview", agentId, page: safePage, lessonId: row.lessonId, rev: row.revision }, sign)]
          : []),
        lessonButton("Delete", { v: 1, op: "delete", agentId, page: safePage, lessonId: row.lessonId, rev: row.revision }, sign),
      ];
      return [section(`[${scopeLabel(row)}] ${row.text}`), actions(...buttons)];
    }),
    actions(...moves),
  ];
  return modal({ v: 1, op: "list", agentId, page: safePage }, blocks);
}

/** Handles clicks inside the per-agent lessons modal (list, preview promote, confirm promote, delete). */
export async function lessonsAction(
  data: IUIKitBlockIncomingInteraction,
  read: IRead,
  http: IHttp,
  actorId: string,
): Promise<IUIKitSurfaceViewParam | string> {
  const sign = await navigationSigner(read, actorId);
  if (sign === undefined) return adminProblem("off") ?? "Admin commands are not set up here.";
  const state = parseState(data.value, sign);
  if (state === undefined) return problemView("That lesson button is no longer valid.");
  if (state.op === "list") return listLessonsView(read, http, actorId, state.agentId, state.page, sign);
  const { agentId, lessonId = "", rev = 0, page } = state;
  const ifMatch = `"rev-${String(rev)}"`;
  if (state.op === "preview") {
    const answer = await adminRequest(read, http, actorId, {
      method: "POST", path: `/agents/${agentId}/lessons/${lessonId}/promote`, query: { dryRun: "true" }, ifMatch,
    });
    if (typeof answer === "string") return adminProblem(answer) ?? "Could not preview promotion.";
    if (answer.status < 200 || answer.status >= 300) {
      return adminProblem(answer) ?? lessonErrorText(answer.body["error"]);
    }
    const row = parseLessonRow(answer.body["lesson"]);
    if (row === undefined) return "Could not read the lesson preview from the engine.";
    return modal({ ...state }, [
      section(`Promote this ${scopeLabel(row)} lesson to all rooms for ${agentId}?`),
      section(row.text),
      context("Once promoted, every room where this agent works will follow this note."),
      actions(
        lessonButton("Confirm promote", { v: 1, op: "promote", agentId, page, lessonId, rev: row.revision }, sign),
        lessonButton("Cancel", { v: 1, op: "list", agentId, page }, sign),
      ),
    ]);
  }
  if (state.op === "promote") {
    const answer = await adminRequest(read, http, actorId, {
      method: "POST", path: `/agents/${agentId}/lessons/${lessonId}/promote`, ifMatch,
    });
    if (typeof answer === "string") return adminProblem(answer) ?? "Could not promote lesson.";
    if (answer.status < 200 || answer.status >= 300) {
      return listLessonsView(read, http, actorId, agentId, page, sign, lessonErrorText(answer.body["error"]));
    }
    return listLessonsView(read, http, actorId, agentId, page, sign, "Lesson promoted to all rooms.");
  }
  const answer = await adminRequest(read, http, actorId, {
    method: "DELETE", path: `/agents/${agentId}/lessons/${lessonId}`, ifMatch,
  });
  if (typeof answer === "string") return adminProblem(answer) ?? "Could not delete lesson.";
  if (answer.status < 200 || answer.status >= 300) {
    return listLessonsView(read, http, actorId, agentId, page, sign, lessonErrorText(answer.body["error"]));
  }
  return listLessonsView(read, http, actorId, agentId, page, sign, "Lesson deleted.");
}
