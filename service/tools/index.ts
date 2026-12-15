import { checkJson } from "../secrets/handoff.ts";
import type { OutboundDataGuard } from "../token-agent/data-guard.ts";
import type { ScopedAppRead } from "./rocketchat.ts";
import type { ToolsInput } from "@mastra/core/agent";
import type { Config } from "../config.ts";
import { type Actor, type Ledger, ledgered } from "../ledger.ts";
import { memoryRunId } from "../memory.ts";
import { hasGitHubToken } from "../consumers/github.ts";
import { catalogue, type GitHubMode, requireSettings, type ToolName, toolReaches } from "./catalogue.ts";
import { docsIndex, docsTools } from "./docs.ts";
import { githubTools } from "./github.ts";
import type { ImageReach } from "./files.ts";
import type { Fetch } from "./http.ts";
import { jiraTools } from "./jira.ts";
import { type Conversation, conversationKey, rocketChatTools } from "./rocketchat.ts";
import { type Limits, modelVisible } from "./visible.ts";
import { type WeatherCache, weatherCache, weatherTools } from "./weather.ts";
import { createWebSearchCache, type WebSearchCache, type WebSearchCapStore, webSearchTools } from "./web-search.ts";

/**
 * Deployment caches contain public indexes, public weather forecasts, and public web search results (one cache per
 * installation shared across agents, because search results are public data and the key is the redacted query).
 * The durable per-agent web search daily attempt cap store is kept separate from the volatile result cache.
 */
export function sourceCaches(
  fetchImpl: Fetch,
  weather: WeatherCache = weatherCache(),
  webSearchCache: WebSearchCache = createWebSearchCache(),
  webSearchCap?: WebSearchCapStore,
) {
  return { docs: docsIndex(fetchImpl), weather, webSearchCache, webSearchCap };
}

type Built = ToolsInput[string] & {
  execute?: (input: never, context: never) => Promise<unknown>;
  requireApproval?: (input: unknown, ctx?: { requestContext?: Record<string, unknown> }) => Promise<boolean>;
  beforeApproval?: (input: unknown, ctx: { requestContext?: Record<string, unknown> }) => Promise<{ proceed: false; output: unknown } | undefined>;
};

/** The access ledger every tool call writes to, and the log its failures go to (ADR 0047). */
export interface Access { checkGrant?(): void; dataGuard?: OutboundDataGuard | undefined; ledger: Pick<Ledger, "write">; scopedRead?: ScopedAppRead; log: (line: Record<string, unknown>) => void }

/**
 * Who a tool call runs for, from the conversation run.ts sets from the
 * signed request: the asker, or a trigger's owner. Undefined when there is
 * neither, and then no credential is used.
 */
export function actorOf(context: unknown): Actor | undefined {
  const requestContext = (context as { requestContext?: { get(key: string): unknown } } | undefined)?.requestContext;
  const conversation = requestContext?.get(conversationKey) as Conversation | undefined;
  if (conversation?.userId === undefined || conversation.username === undefined) return undefined;
  return {
    userId: conversation.userId, username: conversation.username, via: conversation.via ?? "asker", roomId: conversation.roomId, threadId: conversation.threadId,
    runId: conversation.replyId === undefined ? undefined : memoryRunId(conversation.threadId, conversation.replyId),
  };
}

/**
 * Every call runs inside an access scope and writes its ledger rows before
 * its result is returned (ADR 0047). Every result the tool returns then goes
 * through modelVisible before Mastra hands it to the model or stores it
 * (ADR 0035). The tool's own execute, which validates the input, runs first.
 * This is the one place a result can pass, so no tool can skip either.
 */
function visibleResults(name: ToolName, tool: Built, access: Access, githubMode?: GitHubMode): Built {
  const execute = tool.execute;
  if (execute === undefined) throw new Error(`${name} has no execute`);
  const limits: Limits | undefined = (catalogue[name] as { limits?: Limits }).limits;
  const outbound = catalogue[name].egress !== "workspace";
  const reaches = toolReaches(name, { githubMode });
  // Built-in jira_* and token-backed github_* reads carry operator credentials and taint the answer before releasing output (ADR 0083).
  const credentialSource = reaches?.credential === true && !reaches.room ? `builtin:${(catalogue[name] as { group?: string }).group ?? name}` : undefined;
  const guard = outbound ? access.dataGuard : undefined;
  const recorded = ledgered(name, (input: never, context: never) => execute.call(tool, input, context), access.ledger, actorOf, access.log);
  const schema = (tool as { inputSchema?: { safeParse?(value: unknown): { success: boolean; data?: unknown } } }).inputSchema;
  const normalize = (input: unknown): unknown => {
    const parsed = schema?.safeParse?.(input);
    return parsed?.success === true ? parsed.data : input;
  };
  if (guard !== undefined) {
    guard.registerNormalizer?.(name, normalize);
    tool.requireApproval = (input: unknown, ctx?: { requestContext?: Record<string, unknown> }) => guard.require(name, input, ctx?.requestContext, credentialSource);
    tool.beforeApproval = async (input: unknown, ctx: { requestContext?: Record<string, unknown> }) => {
      const refused = await guard.before(name, input, ctx.requestContext, credentialSource);
      return refused === undefined ? undefined : { proceed: false as const, output: refused.output };
    };
  }
  tool.execute = async (input: never, context: never) => {
    const attempt = guard === undefined ? undefined : await guard.attempt(name, input, context, credentialSource);
    if (attempt !== undefined && "refused" in attempt) return modelVisible(attempt.refused, limits);
    try {
      access.checkGrant?.();
      if (access.checkGrant) {
        // An input that holds a registered value never runs.
        checkJson(JSON.stringify([input]));
      }
      const raw = await recorded(input, context);
      const result = modelVisible(raw, limits);
      access.checkGrant?.();
      if (credentialSource !== undefined && guard !== undefined) {
        await guard.recordConnectorRead(credentialSource, "shared");
      }
      await attempt?.finish("ok");
      return attempt?.fact !== undefined && typeof result === "object"
        ? { ...result, approval: attempt.fact }
        : result;
    } catch (error) {
      await attempt?.finish("error").catch(() => undefined);
      throw error;
    }
  };
  return tool;
}

/**
 * The tools a team turns on, and no others, with redacted results. Throws when
 * one lacks its credentials (catalogue.ts). Every call writes the access
 * ledger (ADR 0047).
 */
export function teamTools(names: readonly ToolName[], config: Pick<Config, "appUrl" | "appSecret" | "github" | "jira" | "weather" | "web">, fetchImpl: Fetch, access: Access, caches = sourceCaches(fetchImpl), options?: { images?: ImageReach; otherThread?: boolean; agentId?: string; command?: string; botName?: string }): ToolsInput {
  requireSettings(names, config);
  const images = options?.images ?? false;
  const dataGuard = access.dataGuard;
  const all: Partial<Record<ToolName, ToolsInput[string]>> = {
    ...rocketChatTools({ appUrl: config.appUrl, secret: config.appSecret, fetch: fetchImpl, scopedRead: access.scopedRead }, {
      files: names.includes("rocketchat_attachment_read"),
      thread: names.includes("rocketchat_thread_read"),
      images,
      ...(options?.otherThread === undefined ? {} : { otherThread: options.otherThread }),
      ...(options?.command === undefined ? {} : { command: options.command }),
      ...(options?.botName === undefined ? {} : { botName: options.botName }),
      ...(dataGuard === undefined ? {} : { onRead: (info) => dataGuard.onRocketChatRead(info) }),
    }),
    ...(names.some((name) => name.startsWith("github_")) ? githubTools({ repositories: config.github.repositories, mode: config.github.mode, token: config.github.credential ?? config.github.token, fetch: fetchImpl }, names.includes("github_read_file"), names.includes("github_list_dir")) : {}),
    ...docsTools(fetchImpl, names.includes("docs_read"), caches.docs),
    ...(config.weather === undefined ? {} : weatherTools(fetchImpl, { contact: config.weather.contact, ...(config.weather.rehearsalUrl !== undefined ? { rehearsalUrl: config.weather.rehearsalUrl } : {}), cache: caches.weather })),
    ...(config.web === undefined || config.web.provider === "none" ? {} : webSearchTools(fetchImpl, {
      settings: config.web,
      capStore: caches.webSearchCap,
      resultCache: caches.webSearchCache,
      agentId: options?.agentId,
      log: access.log,
      checkGrant: access.checkGrant === undefined ? undefined : () => { access.checkGrant?.(); },
    })),
    ...(config.jira === undefined ? {} : jiraTools(config.jira, fetchImpl)),
  };
  const githubMode: GitHubMode = hasGitHubToken(config.github) ? "token" : "public";
  return Object.fromEntries(names.map((name) => {
    const tool = all[name];
    if (tool === undefined) throw new Error(`the tool catalogue lists ${name}, but no module builds it`);
    return [name, visibleResults(name, tool as Built, access, githubMode)];
  }));
}
