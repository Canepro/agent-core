import type { Agent } from "@mastra/core/agent";
import { MastraError } from "@mastra/core/error";
import { WORKSPACE_TOOLS } from "@mastra/core/workspace";
import { fileTools } from "./workspace/workspace.ts";
import type { RequestContext } from "@mastra/core/request-context";
import type { ToolResult } from "./checks.ts";
import { analyzeAnswerLayout, withoutLines } from "./layout.ts";
import { memoryRunId, memoryThreadId } from "./memory.ts";
import { doneMark, doneWord, shownName, statusEmoji } from "./persona.ts";
import type { Rich } from "./contract/callbacks.ts";
import { unknownToolName as unknownName } from "./run-progress.ts";
import type { MemoryScope, Question } from "./run.ts";
import { appendMissingSourcesToRetained, docsSourcesFromResults, insertLines, mergeSources, releaseSourcesFromResults, sourceLine } from "./sources.ts";
import { asRecord, safeCode } from "./tools/http.ts";
import { evidenceJson } from "./tools/visible.ts";
import { weatherCardFromResults, weatherCardPlainSummary } from "./weather-card.ts";

/** The most skills and tools the footer names; more show as a count. */
const footerNames = 4;

export const evidenceTimeoutMs = 5000;
export const skillTools = ["skill", "skill_search", "skill_read"];

export interface Registered { tools: Set<string>; skills: Set<string> }

export async function registered(agent: Agent, requestContext: RequestContext): Promise<Registered> {
  const workspace = await agent.getWorkspace({ requestContext });
  const scoped = await workspace?.skills?.getScoped?.({ requestContext }) ?? workspace?.skills;
  const skills = await scoped?.list() ?? [];
  const agents = Object.keys(await agent.listAgents({ requestContext })).map((name) => `agent-${name}`);
  // A token agent's file tools (ADR 0070) come with its workspace, not its tools; each still lists only while enabled.
  const files = workspace?.hasFilesystemConfig() === true ? fileTools : [];
  // Its command tool (ADR 0071) comes with its command box the same way, listed only while commands are on.
  const commands = workspace?.sandbox === undefined ? [] : [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND];
  return {
    tools: new Set([...Object.keys(await agent.listTools({ requestContext })), ...agents, ...files, ...commands, ...(skills.length === 0 ? [] : skillTools)]),
    skills: new Set(skills.map((skill) => skill.name)),
  };
}

// Mastra 1.85.0's workspace `skill` and `skill_read` tools return these plain strings after marking the span
// unsuccessful rather than throwing or returning an error envelope (src/workspace/skills/tools.ts).
const skillNotFound = /^Skill "[\s\S]*" not found\. (?:Available skills: [^\n]*|(?:Closest matches: [^\n]+\. )?Use the `skill_search` tool to find other skills\.)$/;
const skillFileNotFound = /^File "[\s\S]*" not found in skill "[\s\S]*"\.(?:\nAvailable files: [^\n]+)?$/;

/**
 * The log fields of a tool result that reports a failure (failure() in
 * tools/http.ts, connector refusals, Mastra workspace skill not-found strings,
 * or tool error envelopes): the HTTP status and the provider's error code,
 * never the error text.
 */
export function toolFailure(result: unknown, toolName?: string): { status?: number; errorCode?: string } | undefined {
  if (typeof result === "string") {
    if (toolName === "skill" && skillNotFound.test(result)) return { errorCode: "SKILL_NOT_FOUND" };
    if (toolName === "skill_read") {
      if (skillNotFound.test(result)) return { errorCode: "SKILL_NOT_FOUND" };
      if (skillFileNotFound.test(result)) return { errorCode: "SKILL_FILE_NOT_FOUND" };
    }
    return undefined;
  }
  const record = asRecord(result);
  if (typeof record["error"] !== "string" && record["error"] !== true && record["isError"] !== true) return undefined;
  const status = record["status"];
  const code = safeCode(record["errorCode"]);
  return {
    ...(typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
    ...(code === undefined ? {} : { errorCode: code }),
  };
}

/** Mastra's error for a model step that reached its output limit with no text and no tool call (@mastra/core 1.85). */
export function outputSpent(error: unknown): boolean {
  return error instanceof MastraError && error.id === "AGENT_STREAM_ERROR" && asRecord(error.details)["finishReason"] === "length";
}

/** Resolves the run's memory thread, resource and run id: a token agent's own scope, or the thread's defaults. */
export function resolveMemoryScope(question: Question, own: MemoryScope | undefined): MemoryScope {
  return {
    thread: own?.thread ?? memoryThreadId(question.threadId),
    resource: own?.resource ?? `rc-room-${question.roomId}`,
    runId: own?.runId ?? memoryRunId(question.threadId, question.replyId),
  };
}

/**
 * What earlier turns of this thread read: the user's messages and every
 * stored tool call and result, without the agent's own answers, so a
 * follow-up may cite what an earlier turn looked up but not what an earlier
 * answer claimed.
 */
export async function earlierEvidence(agent: Agent, scope: MemoryScope, requestContext: RequestContext): Promise<string> {
  const recall = async (): Promise<string> => {
    const memory = await agent.getMemory({ requestContext });
    const recalled = await memory?.recall({ threadId: scope.thread, resourceId: scope.resource, perPage: false });
    return evidenceJson((recalled?.messages ?? []).map((message) => message.role === "user" ? message.content : message.content.parts.filter((part) => part.type === "tool-invocation")));
  };
  // A slow store must not hold the run and its slot: without earlier turns, their citations are only marked unverified.
  const late = new Promise<string>((resolve) => { setTimeout(() => { resolve(""); }, evidenceTimeoutMs).unref(); });
  return Promise.race([recall().catch(() => ""), late]);
}

/**
 * Builds the final plain text and rich parts for a completed answer, naming
 * only skills and tools that succeeded. The sources are the model's closing
 * list, then docs pages and releases read by tag (service/sources.ts); the plain text
 * gains those added pages too, under the answer's one "Sources" heading.
 * `engineSourcesAdded` counts the added pages, which end `rich.sources`.
 */
export function formatAnswerReply(input: {
  body: string;
  hasAnswer: boolean;
  results: readonly ToolResult[];
  notes: string;
  skills: readonly string[];
  tools: readonly string[];
  linkHosts: ReadonlySet<string>;
  names: Readonly<Record<string, string>>;
  elapsedMs: number;
}): { text: string; rich: Rich; engineSourcesAdded: number } {
  const seconds = `${String(Math.max(1, Math.round(input.elapsedMs / 1000)))} s`;
  // The skills, then the tools that succeeded, by their short names; an unknown id is left out.
  const named = [...new Set([...input.skills, ...input.tools.filter((name) => !name.startsWith("skill"))].filter((id) => id !== unknownName).map((id) => shownName(id, input.names)))];
  const shown = named.length <= footerNames ? named : [...named.slice(0, footerNames - 1), `${String(named.length - footerNames + 1)} more`];
  const used = [`${statusEmoji.done} ${doneWord}`, seconds, ...shown].join(" · ");
  // The rich message's context line is small, muted text, where the ✅ emoji would be drawn twice its size; a text check mark is not.
  const context = [`${doneMark} ${doneWord}`, seconds, ...shown].join(" · ");
  const weatherCard = input.hasAnswer ? weatherCardFromResults(input.results, input.linkHosts) : undefined;
  let layoutSource = input.body;
  let weatherSuffix: string | undefined;
  if (weatherCard !== undefined) {
    const credit = weatherCard.credit;
    layoutSource = input.body === credit
      ? ""
      : input.body.endsWith(`\n\n${credit}`)
        ? input.body.slice(0, input.body.length - credit.length - 2)
        : input.body;
    weatherSuffix = `${weatherCardPlainSummary(weatherCard)}\n\n${credit}`;
  }
  const { layout, sourcesSection } = analyzeAnswerLayout(layoutSource, input.linkHosts);
  // A closing list too long to show apart stays whole in the answer, and nothing is added to it.
  const engine = input.hasAnswer && sourcesSection.kind !== "retained-oversized" ? [
    ...docsSourcesFromResults(input.results, input.linkHosts),
    ...releaseSourcesFromResults(input.results, input.linkHosts),
  ] : [];
  const { sources, added } = mergeSources({ modelSources: layout.sources, engineSources: engine, linkHosts: input.linkHosts });
  // The plain text keeps the model's words and its one Sources heading: an added page goes under it, or under a new one when there is none.
  const bullets = added.map((source) => `- ${sourceLine(source, input.linkHosts)}`);
  // A Sources heading the layout cut with no source to go under it leaves the plain text too: no form shows it empty.
  let body = sourcesSection.kind === "extracted" && sources.length === 0 ? withoutLines(layoutSource, sourcesSection.headingLine, sourcesSection.endLine) : layoutSource;
  let sourcesBlock: string | undefined;
  if (added.length > 0) {
    switch (sourcesSection.kind) {
      case "none": sourcesBlock = `Sources:\n${bullets.join("\n")}`; break;
      case "extracted": body = insertLines(layoutSource, sourcesSection.endLine, bullets); break;
      case "retained-non-list": body = appendMissingSourcesToRetained(layoutSource, added, input.linkHosts) ?? layoutSource; break;
      case "retained-oversized": break;
    }
  }
  const text = `${[body, input.notes, weatherSuffix, sourcesBlock].filter((part): part is string => part !== undefined && part !== "").join("\n\n")}\n\n_${used}_`;
  const richAnswer = [layout.answer, input.notes, weatherSuffix].filter((part): part is string => part !== undefined && part !== "").join("\n\n");
  const rich: Rich = { answer: richAnswer, drafts: layout.drafts, sources, context, ...(weatherCard === undefined ? {} : { weatherCard }) };
  return { text, rich, engineSourcesAdded: added.length };
}
