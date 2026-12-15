import { z } from "zod";
import { browserDriverMs, maxPngBytes, onlineFields, renderSchema, runIdPattern, viewportPng } from "./protocol.ts";

/** The driver allows one budget for startup and a fresh one for each action. */
export const browserActionMs = browserDriverMs + 5000;
export const browserOpenMs = browserDriverMs + browserActionMs;

// ADR 0071 §6.3. Check the raw path before URL parsing can discard dot segments or normalize backslashes.
export const siteOrigin = "http://127.0.0.1:8080";
export function siteUrl(url: string): boolean {
  if (!url.startsWith(siteOrigin + "/") || /[\r\n\t]/.test(url)) return false;
  const raw = url.slice(siteOrigin.length).split(/[?#]/, 1)[0] ?? "";
  try {
    // decodeURI preserves escaped reserved punctuation, unlike the server's decodeURIComponent. None can form
    // a dot segment, NUL or backslash, and encoded slashes are refused separately on the raw path.
    const path = decodeURI(raw);
    return new URL(url).origin === siteOrigin && !/%(?:2f|5c|00)/i.test(raw) && !path.includes("\\") && !path.includes("\0") && !path.includes("//") && !path.split("/").includes("..");
  } catch { return false; }
}
// ADR 0071 amendment: an online page's address is https with a host name (no IP literal or userinfo), at most
// 2,048 characters, its fragment dropped. Answers the canonical form; the runner and driver accept only that.
export function webUrl(raw: string): string | undefined {
  const url = URL.canParse(raw) && raw.length <= 2048 && !/[\s\0]/.test(raw) ? new URL(raw) : undefined;
  if (url?.protocol !== "https:" || url.username || url.password || /^[\d.]+$|^\[/.test(url.hostname)) return undefined;
  url.hash = "";
  return url.href;
}
/** A page's or frame's origin as the box reports it: an https or http origin, else null (opaque). */
export const origin = z.string().max(300).regex(/^https?:\/\/[^/]+$/).nullable();
export const lineBytes = 65_536, snapshotBytes = 48 * 1024, screenshotBytes = lineBytes + Math.ceil(maxPngBytes / 3) * 4;
// Protocol amendment from the B2 driver relay: Mastra also prefixes top-level references with a frame id.
export const browserRef = z.string().regex(/^@(?:f[0-9]+)?e[0-9]+$/), browserOption = z.string().min(1).max(200);
const generation = z.int().nonnegative(), target = { generation, ref: browserRef, origin: origin.unwrap().optional() };
const fact = z.string().max(80).regex(/^[^\p{Cc}\p{Bidi_Control}]*$/u);
const elements = z.record(target.ref, z.strictObject({ role: fact, name: fact, origin: origin.optional() })).refine(map => Object.keys(map).length <= 200);
const action = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("browser_goto"), url: z.string().refine(url => siteUrl(url) || webUrl(url) === url, "page-outside-site") }),
  z.strictObject({ tool: z.literal("browser_snapshot"), interactiveOnly: z.boolean().optional() }),
  z.strictObject({ tool: z.literal("browser_screenshot") }),
  z.strictObject({ tool: z.literal("browser_click"), ...target }),
  z.strictObject({ tool: z.literal("browser_type"), ...target, text: z.string().max(2000) }),
  z.strictObject({ tool: z.literal("browser_select"), ...target, value: browserOption.optional(), label: browserOption.optional() })
    .refine(a => (a.value === undefined) !== (a.label === undefined)),
]);
// One JSON action per line (open sends browser_goto). {tool:"browser_close"} ends input. No envelope or session id in the box.
export const closeAction = { tool: "browser_close" } as const;
export type BrowserAction = z.infer<typeof action>;
const page = { generation, title: z.string().max(200), path: z.string().max(1024), cut: z.boolean().optional(), origin: origin.optional() };
// A session survives a pre-dispatch refusal (busy, schema, URL or screenshot allowance) and ordinary page errors.
export const browserAnswer = z.union([
  z.strictObject(page), z.strictObject({ ...page, snapshot: z.string(), elements }),
  z.strictObject({ ...page, png: z.base64().refine(data => viewportPng(Buffer.from(data, "base64"))) }),
  z.strictObject({ ...page, error: z.literal("action-failed") }),
  z.strictObject({ generation, error: z.enum(["page-changed", "element-changed", "gate-refused", "page-outside-site", "timeout"]) }),
]);
export type BrowserAnswer = z.infer<typeof browserAnswer>;

const sessionId = z.string().regex(runIdPattern), conversation = renderSchema.shape.conversation;
export const browserOpen = z.union([z.strictObject({
  conversation, page: z.string().default("index.html").refine(path => siteUrl(siteOrigin + "/" + path), "page-outside-site"),
  files: z.array(z.strictObject({ path: z.string().max(4096), data: z.base64() })).min(1).max(200),
}), z.strictObject({ conversation, url: z.string().refine(url => webUrl(url) === url, "page-outside-site"), ...onlineFields })]);
export const browserAct = z.strictObject({ conversation, sessionId, action });
export const browserClose = z.union([z.strictObject({ conversation, sessionId }), z.strictObject({ agentId: conversation.shape.agentId })]);
export const browserOpened = z.strictObject({ sessionId, network: z.enum(["none", "online"]), answer: browserAnswer });
export const browserClosed = z.strictObject({ closed: z.int().nonnegative() });
export type BrowserOpen = z.input<typeof browserOpen>;
export type BrowserAct = z.infer<typeof browserAct>;
export type BrowserClose = z.infer<typeof browserClose>;
export type BrowserOpened = z.infer<typeof browserOpened>;
