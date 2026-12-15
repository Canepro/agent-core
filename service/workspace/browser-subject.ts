import { domainToUnicode } from "node:url";
import { z } from "zod";
import { browserOption, browserRef } from "../sandbox-runner/browser-protocol.ts";
import { checkBytes } from "../secrets/handoff.ts";
import { approvalPlan, cardButtons, choicesText, covers, forHours, inert, joined, placeOf, shown, stopWords } from "../token-agent/approval-blocks.ts";
import { argsSha256, type ApprovalSubject, type CallArgs, type Scope, type SubjectCall } from "./subject.ts";
import { workspaceScrub } from "./visible.ts";

// The engine supplies the session and page identity, never the model. Bind them even on a same-path reload. `internet` is
// "none" offline, else the Internet mode, digest and epoch; online, `origin` is the element's own frame origin.
const page = { sessionId: z.string().min(1), generation: z.int().nonnegative(), origin: z.string().min(1), internet: z.string().min(1), ref: browserRef };
const action = z.union([
  z.strictObject({ action: z.literal("visit"), host: z.string().min(1).max(253), url: z.string().max(4096), query: z.string().max(1024), queryLength: z.int().nonnegative(), internet: z.string().min(1) }),
  z.strictObject({ ...page, action: z.literal("click") }),
  z.strictObject({ ...page, action: z.literal("type"), text: z.string() }),
  z.strictObject({ ...page, action: z.literal("select"), value: browserOption }),
  z.strictObject({ ...page, action: z.literal("select"), label: browserOption }),
]);
const verbs = { click: "click in", type: "type into", select: "choose in", visit: "visit" };
const tools = new Set(["click", "type", "select"].map((name) => `browser_${name}`));
const visitTools = new Set(["browser_open", "browser_goto", "browser_snapshot", "browser_screenshot"]);
// Offline, or on Approved sites (allow-list), a write may stand for a thread or room; a visit or a Public internet write is once.
const offline = (call: SubjectCall) => (call.subjectKey === "none" || call.subjectKey?.startsWith("allow-list:") === true) && tools.has(call.toolName);
// UiKit holds a plain_text section to 3000 characters, so each paragraph is its own section and a longer one splits between
// whole characters: never inside a surrogate pair or a "\." escape, never before the zero-width space after a character.
const plainSections = (paragraphs: readonly string[], max = 3000) => paragraphs.flatMap(paragraph => {
  const chunks: string[] = [];
  for (const [unit] of shown(paragraph, new Set()).matchAll(/\\?[\s\S]\u200B?/gu)) {
    const last = chunks.at(-1);
    if (last !== undefined && last.length + unit.length <= max) chunks[chunks.length - 1] = last + unit; else chunks.push(unit);
  }
  return chunks.map(text => ({ type: "section", text: { type: "plain_text", text, emoji: false } }));
});
const visibleText = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, (c) => `<U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`);

function detailOf(args: z.infer<typeof action>) {
  if (args.action === "click" || args.action === "visit") return undefined;
  if (args.action === "type") return { title: "Text to type", text: args.text };
  return "value" in args ? { title: "Option value", text: args.value } : { title: "Option label", text: args.label };
}

function canonical({ toolName, args, subjectKey, browser }: CallArgs) {
  const parsed = action.safeParse(args);
  if (!browser?.root || !parsed.success || (parsed.data.action === "visit" ? !visitTools.has(toolName) : toolName !== `browser_${parsed.data.action}`)
    || (subjectKey !== undefined && subjectKey !== parsed.data.internet)) return { ok: false as const, reason: "arguments-refused" };
  const value = parsed.data, detail = detailOf(value);
  if (detail !== undefined) {
    const refused = { ok: false as const, reason: "typed-text-refused" };
    if (value.action === "type" && Array.from(detail.text).length > 200) return refused;
    try { checkBytes(detail.text); } catch { return refused; }
    if (workspaceScrub(browser.root).text(detail.text) !== detail.text) return refused;
  }
  return { ok: true as const, args: value, argsSha256: argsSha256(toolName, value) };
}

export const browserSubject: ApprovalSubject = {
  kind: "browser", canonical,
  scopes: (call) => new Set<Scope>(offline(call) ? ["once", "thread", "room"] : ["once"]),
  standing: (call) => offline(call) ? { kind: "browser", subjectKey: call.subjectKey } : undefined,
  card: (call, offered, hosts) => {
    const facts = call.browser, prepared = canonical(call);
    if (facts === undefined || !prepared.ok) throw new Error("browser-card-unprepared");
    const clean = workspaceScrub(facts.root).text;
    // A visit card shows the whole host, the query's key names and its length (ADR 0071); only a long path is shortened.
    const label = (text: string, max = 80) => {
      const chars = Array.from(clean(text).replace(/["`\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, " "));
      return inert(chars.length > max ? chars.slice(0, max - 3).join("") + "..." : chars.join(""));
    };
    const who = call.named ? "Only a named approver" : "Only the person who asked";
    const { args } = prepared, host = args.action === "visit" ? args.host : args.internet === "none" ? "" : new URL(args.origin).hostname;
    const site = host && (domainToUnicode(host) === host ? host : `${domainToUnicode(host)} (${host})`);
    const first = args.action === "visit" ? `Let ${label(call.agentName)} visit ${label(site, Infinity)}?` : `Let ${label(call.agentName)} ${verbs[args.action]} its browser?`;
    // Approving a site covers the whole page it shows, including what that page embeds from other sites (ADR 0071 amendment).
    const boundary = !host ? `The browser has no internet and sees only a copy of ${label(facts.folder)}. Nothing it does changes your files.`
      : args.internet.startsWith("allow-list:") ? `The browser is online and reaches only this agent's approved sites.`
        : `Approving lets this agent read this site's pages, including content they embed from other sites. Anyone asking this agent in this thread can then use this site.`;
    const parts = (fence: "" | "`") => {
      const word = (value: string, max?: number) => `${fence}"${label(value, max)}"${fence}`;
      const at = args.action === "visit" && args.url ? new URL(args.url) : undefined, path = Array.from(at?.pathname ?? "");
      const address = at && `Address: ${word(at.origin + (path.length > 120 ? `${path.slice(0, 80).join("")}…${path.slice(-30).join("")}` : path.join("")), Infinity)}.`
        + (path.length > 120 ? ` The path is shortened from ${String(path.length)} characters.` : "");
      const query = args.action === "visit" && args.query ? `Query keys: ${word(args.query, Infinity)}, values hidden. Query length: ${String(args.queryLength)} characters.` : "";
      const words = args.action === "visit" ? address : `In the page's own words${host && ` on ${label(site, Infinity)}`}, path ${word(facts.path)}, role ${word(facts.role)}, name ${word(facts.name)}.`;
      return [first, words, query, boundary, `${who} can decide. Expires in ${forHours(call.hours)}.`].filter((part): part is string => part !== undefined && part !== "");
    };
    const detail = detailOf(prepared.args);
    const text = detail === undefined ? "" : visibleText(detail.text);
    // Split image syntax before inert would drop its exclamation marks.
    const fallback = detail === undefined ? undefined : shown(`${detail.title}:\n\`\`\`\n${inert(text.replace(/!(?=\[)/g, "!\u200b"))}\n\`\`\``, new Set());
    const valueBlocks = detail === undefined ? [] : [{ type: "section", text: { type: "plain_text", text: `${detail.title}: "${text}"`, emoji: false } }];
    const card = { agentId: call.agentId, actionId: call.actionId, offered };
    const threadOnly = offered.has("thread") && !offered.has("room");
    const actionWords = args.action === "click" ? "click" : args.action === "type" ? "type" : "choose options";
    const act = threadOnly ? `lets me ${actionWords} on offline pages` : "lets me act in the browser";
    const lets = covers(!call.named), dm = call.dm === true;
    const stop = stopWords(!call.named, dm, "stop approving browser actions");
    const choices = {
      once: "Only this action.",
      thread: lets(act, threadOnly
        ? `in this thread for ${forHours(call.hours)} or ${stop}. I ask again after reading private data.`
        : `in this thread without asking again, for ${forHours(call.hours)}.`),
      room: lets(act, `in any thread of ${placeOf(dm).place} without asking again, ${stop}.`),
    };
    return { msg: joined([shown(joined(parts("`")), new Set()), fallback, choicesText(card, choices, hosts)]),
      blocks: [approvalPlan(call.steps), ...plainSections(parts("")), ...valueBlocks, ...cardButtons(card, call.appId, choices, hosts)] };
  },
};
