import { basename, extname } from "node:path";
import type { ToolsInput } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { isFenced } from "../failures.ts";
import { identities, ledgered, noteRead, useIdentity } from "../ledger.ts";
import { maxPageBytes, type RenderRequest, type RunnerDoctor, RunnerError, type RunnerReason, viewport, viewportPng } from "../sandbox-runner/protocol.ts";
import { browserState } from "./browser-state.ts";
import { type Page as SessionPage, screenshotHeld, screenshotHeldLine, sessionTools } from "./browser-session.ts";
import { turnScope } from "../token-agent/authority.ts";
import { actorOf } from "../tools/index.ts";
import { modelVisible } from "../tools/visible.ts";
import { type BrowserRunner, callScope, noteAction, type Scope, sha256, targetIn, tmidOf, type WorkspaceParts } from "./call.ts";
import { inOpenRoom } from "./locks.ts";
import { postableBytes } from "./paths.ts";
import { pausedLine } from "./sandbox-client.ts";
import type { BridgeAccess } from "./tools.ts";

// File previews and live viewport captures share the same verified upload and ledger path.
// The preview is listed only while the signed doctor says the browser is on, the policy is ask or allow,
// the room is allowed by computerRoomIds (all rooms by default) and the agent keeps files. A connector does not hide it:
// a call whose answer is tainted (ADR 0083, screenshotHeld) is refused after the file's folder taint is loaded.
// The path check and read hold the room lock so a command box cannot swap a folder for a link between them.
// A room paused because its command box may still be running is refused there. Sessions and their approval
// checks live in browser-session.ts.
export const browserToolName = "browser_screenshot_file";

/** Asks the runner's doctor at once and every `refreshMs` after, so a runner that gains or loses its browser shows
 *  within that time whether or not anyone asks the agent anything. */
export function browserRunner(client: BrowserRunner["client"], log: (line: Record<string, unknown>) => void, refreshMs = 60_000): BrowserRunner {
  const pages = new Map<string, SessionPage>();
  let reachable = false, sessions = false, ready = false, answered: boolean | undefined, lastSessions = false, unreachable = false, asking: Promise<void> | undefined, lastDoctor: RunnerDoctor | undefined;
  const listeners: (() => void)[] = [];
  const ask = () => {
    if (asking !== undefined) return;
    const checked = [...pages];
    asking = client.doctor().then((report) => {
      reachable = report.ready;
      lastDoctor = report;
      const live = report.liveSessions;
      if (live) for (const [id, page] of checked) {
        if (pages.get(id) === page && !live.includes(sha256(page.sessionId))) pages.delete(id);
      }
      sessions = report.ready && report.browser && report.browserSessions === true && report.browserDriver === true;
      return report.ready && report.browser;
    }, () => {
      reachable = sessions = false;
      lastDoctor = undefined;
      // Said once, so an operator can tell why a page agent with Browser ticked runs without the tool (ADR 0082).
      if (!unreachable) log({ event: "workspace-browser-unreachable" });
      unreachable = true;
      return undefined;
    }).then((said) => {
      const now = said === true;
      if (now !== ready) log({ event: "workspace-browser-state", browser: now });
      ready = now;
      // A failed ask leaves what the doctor last answered, so a runner restart never refuses a page agent (ADR 0082).
      if (said === undefined || (said === answered && sessions === lastSessions)) return;
      lastSessions = sessions;
      answered = said;
      for (const listener of listeners) listener();
    }).finally(() => { asking = undefined; });
  };
  ask();
  setInterval(ask, refreshMs).unref();
  return { client, pages, reachable: () => reachable, sessions: () => sessions, ready: () => ready, doctor: () => lastDoctor, lost: () => { lastDoctor = undefined; ready = false; ask(); }, answered: () => answered, onAnswered: (listener) => { listeners.push(listener); } };
}

export function browserSelf(parts: WorkspaceParts) {
  const state = browserState(parts);
  if (state.preview.reason === "browser-off" || state.preview.reason === "host-browser-off") return;
  return { ...state, someRooms: parts.approvalPolicy().computerRoomIds !== undefined };
}

const kinds: Readonly<Record<string, RenderRequest["kind"]>> = { ".html": "html", ".htm": "html", ".svg": "svg" };
const refused = (error: string) => modelVisible({ error });
const lines = {
  off: "Refused: the browser is turned off for this agent.",
  unavailable: "The browser is not available on this host right now, so no screenshot was posted.",
  notHere: "Refused: the browser is not turned on in this room.",
  outside: "Refused: that path is outside this thread's files and this room's folder.",
  kind: "Refused: the browser opens only an HTML or SVG file (.html, .htm or .svg).",
  room: "This room is outside where the agent works.",
  noFile: `There is no such file in this thread's files, or it is larger than ${String(maxPageBytes / 1024 / 1024)} MB.`,
  failed: "The page could not be opened in the browser, so no screenshot was posted.",
  post: "The screenshot could not be posted.",
};
const reasonLines: Partial<Record<RunnerReason, string>> = {
  timeout: "The browser did not finish in time, so no screenshot was posted.",
  transport: "The browser cannot be reached right now, so no screenshot was posted.",
  capacity: "The browser is busy right now. Try again shortly.",
  "isolation-unavailable": "The browser is not available on this host right now, so no screenshot was posted.",
};
const pngName = (path: string): string => `${basename(path, extname(path)).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 100) || "page"}.png`;
const context = (ctx: unknown) => ctx as { requestContext?: Parameters<typeof callScope>[1]; agent?: { toolCallId?: string } };

type Page = { target: { scope: "refused" }; kind?: undefined; page?: undefined }
  | { target: { scope: "thread" | "room"; relativePath: string }; kind: RenderRequest["kind"] | undefined; page: Buffer | undefined };

/** The page a call names, its path classified and its bytes read through the post's own door; run under the room's lock. */
async function readPage(parts: WorkspaceParts, scope: Scope, input: { path: string }): Promise<Page> {
  const target = await targetIn(scope, input, parts.reach());
  if (target.scope === "refused") return { target };
  const kind = kinds[extname(target.relativePath).toLowerCase()];
  return { target, kind, page: kind === undefined ? undefined : await postableBytes(target, scope, maxPageBytes) };
}

/** The browser tool for this agent, or none while the host has no runner. */
export function browserTools(parts: WorkspaceParts, access: BridgeAccess): ToolsInput {
  const runner = parts.browser;
  if (runner === undefined) return {};
  const upload = (name: string) => ledgered(name, async (input: { scope: Scope; name: string; png: Buffer }) => {
    const { roomId, threadId } = input.scope.conversation;
    const signal = turnScope.getStore()?.signal;
    const transport = signal === undefined ? access.transport : access.transport.withSignal(signal);
    useIdentity(identities.rocketChatApp);
    const sent = await transport.upload(roomId, { name: input.name, type: "image/png", bytes: input.png }, { tmid: tmidOf({ roomId, threadId, replyId: input.scope.replyId }) });
    noteRead("rocketchat", "message", [sent.id]);
    return sent;
  }, access.ledger, actorOf, (line) => { parts.log(line); });

  const previewError = (off: ReturnType<typeof browserState>["preview"]["reason"]) =>
    off === "room-not-allowed" ? lines.notHere : off === "runner-unavailable" || off === "browser-image-missing" ? lines.unavailable : lines.off;

  const tool = createTool({
    id: browserToolName,
    description: "Open one HTML or SVG file from this thread's files (or this room's folder at `../_room`) in a private browser with no internet, and post a screenshot of what it shows into this thread as part of the answer. Give its path, such as `report.html`. This preview does not interact with the page.",
    inputSchema: z.object({ path: z.string().min(1).max(512) }),
    execute: async (input, ctx) => {
      const scope = callScope(parts, context(ctx).requestContext);
      const row = { toolCallId: context(ctx).agent?.toolCallId ?? "", toolName: browserToolName, targetPath: "", argsSha256: sha256(JSON.stringify(input)) };
      try {
        const off = browserState(parts, scope.conversation.roomId).preview.reason;
        if (off !== undefined) { await noteAction(parts, scope, row, "thread", "refused"); return refused(previewError(off)); }
        if (await access.allowed(scope.conversation.roomId) !== undefined) { await noteAction(parts, scope, row, "thread", "refused"); return refused(lines.room); }
        // The path is classified and the file read under the room's lock: a command box of this room runs under it too.
        // A room a command paused while this call waited is refused there, unread (locks.ts lockOpenRoom).
        const read = await inOpenRoom<Page | "paused">(scope.roomRoot, () => readPage(parts, scope, input), () => Promise.resolve("paused"));
        if (read === "paused") { await noteAction(parts, scope, row, "thread", "unavailable"); return refused(pausedLine); }
        const { target } = read;
        if (target.scope === "refused") { await noteAction(parts, scope, row, "thread", "path-refused"); return refused(lines.outside); }
        const at = { ...row, targetPath: target.relativePath };
        const { kind, page } = read;
        if (kind === undefined) { await noteAction(parts, scope, at, target.scope, "refused"); return refused(lines.kind); }
        if (page === undefined || page.byteLength === 0) { await noteAction(parts, scope, at, target.scope, "error"); return refused(lines.noFile); }
        // ADR 0083: load folder taint before rendering or uploading a preview screenshot.
        await parts.taint?.onFileRead(scope.conversation, target.scope === "room");
        if (screenshotHeld()) { await noteAction(parts, scope, at, target.scope, "refused"); return refused(screenshotHeldLine); }
        const { agentId } = parts, { roomId, threadId } = scope.conversation;
        const rendered = await runner.client.render({ conversation: { agentId, roomId, threadId }, kind, page: page.toString("base64") }, turnScope.getStore()?.signal).catch((error: unknown) => error instanceof RunnerError ? error : new RunnerError("runner-failed"));
        if (rendered instanceof RunnerError && rendered.reason === "isolation-unavailable") runner.lost();
        const png = rendered instanceof RunnerError ? undefined : Buffer.from(rendered.png, "base64");
        if (png === undefined || !viewportPng(png)) {
          await noteAction(parts, scope, at, target.scope, "error");
          return refused((rendered instanceof RunnerError ? reasonLines[rendered.reason] : undefined) ?? lines.failed);
        }
        const lateOff = browserState(parts, scope.conversation.roomId).preview.reason;
        if (lateOff !== undefined) { await noteAction(parts, scope, at, target.scope, "refused"); return refused(previewError(lateOff)); }
        if (screenshotHeld()) { await noteAction(parts, scope, at, target.scope, "refused"); return refused(screenshotHeldLine); }
        const sent = await upload(browserToolName)({ scope, name: pngName(target.relativePath), png }, ctx).catch(() => undefined) as { id?: unknown } | undefined;
        const sizes = { bytes: png.byteLength, contentSha256: sha256(png) };
        if (typeof sent?.id !== "string") { await noteAction(parts, scope, { ...at, ...sizes }, target.scope, "error"); return refused(lines.post); }
        await parts.taint?.recordDelivery({ roomId, messageId: sent.id });
        await noteAction(parts, scope, { ...at, ...sizes }, target.scope, "ok");
        return modelVisible({ messageId: sent.id, path: target.relativePath, width: viewport.width, height: viewport.height, bytes: sizes.bytes, sha256: sizes.contentSha256 });
      } catch (error) {
        // A record that could not be written answers with a fixed line; a lost fence ends the turn as itself.
        if (isFenced(error)) throw error;
        return refused(lines.failed);
      }
    },
  });
  return { [browserToolName]: tool, ...sessionTools(parts, access, upload("browser_screenshot")) };
}
