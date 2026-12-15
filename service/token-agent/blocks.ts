import type { Rich } from "../contract/callbacks.ts";
import type { LiveStep } from "../run.ts";
import { appendMissingSourcesToRetained, sourceLine } from "../sources.ts";
import { type WeatherCard, weatherCardMarkdown, weatherCardOf, weatherCardPlainSummary } from "../weather-card.ts";
import { joined, markdown, plainStep, plan, shown } from "./approval-blocks.ts";
import type { Block } from "./transport.ts";
import { lessonUndoActionId, lessonUndoBlockId } from "./wire.ts";

// What a token agent's one answer message shows, as plain text and as UiKit
// blocks. The text is what notifications, search, thread previews and
// clients without blocks read, so it always holds the whole checked answer;
// the web and desktop apps hide it and draw the blocks. Every word here is
// checked text: the answer and its parts come through checkAnswer and
// answerLayout (service/run.ts, service/layout.ts), a person's question goes
// through the same link rule, and no block carries an image field or a
// remote image ("![" is cut everywhere). Links stay only on the team's hosts.
// A forecast's weather card (service/weather-card.ts) is drawn as the Agents
// app draws it (rc-app/src/layout.ts): a card section and one MET Norway
// credit line in place of the summary and credit the answer text keeps.

// The approval card lives in approval-blocks.ts, a leaf an approval subject can import; its names stay reachable here.
export { approvalActionId, approvalBlockId, approvalBlocks, approvalText, type Card, closedCard, type Preview, previewUnavailable } from "./approval-blocks.ts";

export const retryActionId = "token-agent-retry";
const retryBlockId = "token-agent-answer";
export const voteActionId = "token-agent-vote";
const voteBlockId = "token-agent-feedback";
export { lessonUndoActionId, lessonUndoBlockId };
const lessonUndoPattern = /^[a-z0-9][a-z0-9-]{0,62}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An Undo button's value, `<agentId>:<lessonId>`, for a room-scoped lesson noted in this answer (ADR 0084). */
function lessonUndoValue(agentId: string, lessonId: string): string {
  const value = `${agentId}:${lessonId}`;
  if (!lessonUndoPattern.test(value)) throw new Error("token-agent-lesson-undo-value-invalid");
  return value;
}

const valuePattern = /^[a-z0-9][a-z0-9-]{0,62}:[A-Za-z0-9_-]{1,64}$/;

/** A Retry button's value, `<agentId>:<replyId>`: the relay routes the click to that agent; anything else is refused. */
function retryValue(agentId: string, replyId: string): string {
  const value = `${agentId}:${replyId}`;
  if (!valuePattern.test(value)) throw new Error("token-agent-retry-value-invalid");
  return value;
}

/** A thumbs button's value, `<up|down>:<agentId>:<replyId>`. */
const voteValue = (vote: "up" | "down", agentId: string, replyId: string): string => `${vote}:${retryValue(agentId, replyId)}`;

/** The slash asker's question above the answer, as the Agents app quotes it: no image, no mention that pings. */
export function askedLine(username: string, question: string, linkHosts: ReadonlySet<string>): string {
  const [first = "", ...rest] = shown(question.slice(0, 2000), linkHosts).replace(/@/g, "@​").split("\n");
  return [`@${username} asked: ${first}`, ...rest.map((line) => `> ${line}`)].join("\n");
}

/** What the answer shows while it works. */
export interface Working { header?: string | undefined; steps: readonly LiveStep[]; status: string; seconds: number; draft: string }

/** The working message as text: the asker's question, what it does now and for how long, and the checked draft so far. */
export const workingText = (view: Working, linkHosts: ReadonlySet<string>): string => shown(joined([view.header, `${plainStep(view.status)} · ${String(view.seconds)} s`, view.draft]), linkHosts);

/** The working message as blocks: the live steps, then the question and the checked draft. */
export function workingBlocks(view: Working, linkHosts: ReadonlySet<string>): Block[] {
  const body = shown(joined([view.header, view.draft]), linkHosts);
  return [plan(view.steps, `${plainStep(view.status)} · ${String(view.seconds)} s`), ...(body === "" ? [] : [markdown(body)])];
}

/** The first message, posted at once: plain text, and its first step as blocks when the relay can update them. */
export function openingMessage(working: string, header: string | undefined, withBlocks: boolean, linkHosts: ReadonlySet<string>): { msg: string; blocks?: Block[] } {
  const status = plainStep(working);
  const view = { header, steps: [{ id: "thinking", title: status, done: false }], status, seconds: 0, draft: "" };
  const msg = shown(joined([header, status]), linkHosts);
  return withBlocks ? { msg, blocks: workingBlocks(view, linkHosts) } : { msg };
}

/** The final reply as run.ts sends it, and what the answer's buttons need. */
interface Answered {
  header?: string | undefined; steps: readonly LiveStep[];
  reply: { text?: string | undefined; error?: string | undefined; rich?: Rich | undefined };
  agentId: string; replyId: string; appId?: string | undefined; retry: boolean;
  /** Non-admin room lesson learned on this turn, rendered as "Noted for this channel." with an Undo button (ADR 0084). */
  learnedLesson?: { readonly lessonId: string } | undefined;
}

const fenced = (draft: string): string => `\`\`\`\n${draft}\n\`\`\``;

/** run.ts ends the reply text with its one footer line; the blocks show the same line as the footer. */
const footerOf = (reply: Answered["reply"]): string | undefined => /\n\n(_[^\n]+_)$/.exec(reply.text ?? "")?.[1];

/**
 * The final answer as text: question, answer, drafts, a separate Sources list, and exactly one footer. When
 * the answer keeps its own "Sources" heading with no list (layout.ts), a source it does not already link to
 * goes under that heading as a bullet instead, so the text never has two.
 */
export function answeredText(done: Answered, linkHosts: ReadonlySet<string>): string {
  const rich = done.reply.rich;
  const note = done.learnedLesson !== undefined && done.reply.error === undefined ? "Noted for this channel." : undefined;
  if (rich === undefined) return shown(joined([done.header, done.reply.error ?? done.reply.text, note]), linkHosts);
  const retained = rich.sources.length === 0 ? undefined : appendMissingSourcesToRetained(rich.answer, rich.sources, linkHosts);
  const sources = rich.sources.length === 0 || retained !== undefined ? undefined : `Sources:\n${rich.sources.map((source) => `- ${sourceLine(source, linkHosts)}`).join("\n")}`;
  return shown(joined([done.header, retained ?? rich.answer, ...rich.drafts.map(fenced), sources, note, footerOf(done.reply) ?? `_${rich.context}_`]), linkHosts);
}

/** The answer without the weather summary and credit run.ts ends it with, when both are there; else the answer whole. */
function withoutWeather(answer: string, card: WeatherCard): string | undefined {
  const tail = `${weatherCardPlainSummary(card)}\n\n${card.credit}`;
  return answer === tail ? "" : answer.endsWith(`\n\n${tail}`) ? answer.slice(0, answer.length - tail.length - 2) : undefined;
}

/** The final answer as blocks: steps only on error, the answer, any weather card, its sources, one footer, the thumbs and Retry. */
export function answeredBlocks(done: Answered, linkHosts: ReadonlySet<string>): Block[] {
  const { rich, error } = done.reply;
  const blocks: Block[] = error === undefined || done.steps.length === 0 ? [] : [plan(done.steps, "Steps", "error")];
  const card = rich?.weatherCard === undefined ? undefined : weatherCardOf(rich.weatherCard);
  const prose = rich === undefined ? undefined : card === undefined ? rich.answer : withoutWeather(rich.answer, card);
  const drawn = card !== undefined && prose !== undefined;
  const body = shown(joined(rich === undefined ? [done.header, error ?? done.reply.text] : [done.header, drawn ? prose : rich.answer, ...rich.drafts.map(fenced)]), linkHosts);
  if (body !== "" || !drawn) blocks.push(markdown(body));
  if (drawn) {
    blocks.push({ type: "section", blockId: "token-agent-weather", text: { type: "mrkdwn", text: shown(weatherCardMarkdown(card), linkHosts) } });
    blocks.push({ type: "context", blockId: "token-agent-weather-credit", elements: [{ type: "mrkdwn", text: shown(card.credit, linkHosts) }] });
  }
  if (rich !== undefined && rich.sources.length > 0) blocks.push({ type: "context", blockId: "token-agent-sources", elements: [{ type: "mrkdwn", text: `Sources: ${rich.sources.map((source) => sourceLine(source, linkHosts)).join(" · ")}` }] });
  if (rich !== undefined) blocks.push({ type: "context", blockId: "token-agent-footer", elements: [{ type: "mrkdwn", text: shown(rich.context, linkHosts) }] });
  const noted = done.learnedLesson !== undefined && error === undefined ? done.learnedLesson : undefined;
  const appId = done.appId;
  if (appId === undefined) {
    if (noted !== undefined) blocks.push({ type: "context", blockId: `${lessonUndoBlockId}-text`, elements: [{ type: "mrkdwn", text: "Noted for this channel." }] });
    return blocks;
  }
  if (rich !== undefined) {
    const button = (vote: "up" | "down", text: string) => ({ text: { type: "plain_text", text }, value: voteValue(vote, done.agentId, done.replyId) });
    blocks.push({ type: "context_actions", appId, blockId: voteBlockId, elements: [{ type: "feedback_buttons", appId, blockId: voteBlockId, actionId: voteActionId, positive_button: button("up", "Helpful"), negative_button: button("down", "Not helpful") }] });
  }
  if (done.retry) blocks.push({ type: "actions", appId, blockId: retryBlockId, elements: [{ type: "button", appId, blockId: retryBlockId, actionId: retryActionId, text: { type: "plain_text", text: "Retry" }, value: retryValue(done.agentId, done.replyId) }] });
  if (noted !== undefined) {
    blocks.push({ type: "context", blockId: `${lessonUndoBlockId}-text`, elements: [{ type: "mrkdwn", text: "Noted for this channel." }] });
    blocks.push({ type: "actions", appId, blockId: lessonUndoBlockId, elements: [{ type: "button", appId, blockId: lessonUndoBlockId, actionId: lessonUndoActionId, text: { type: "plain_text", text: "Undo" }, value: lessonUndoValue(done.agentId, noted.lessonId) }] });
  }
  return blocks;
}
