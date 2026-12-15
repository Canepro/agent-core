import { allowedLink, linkLabelSafe, linkSafe, unverifiedNote } from "./checks.ts";

// The answer cut into the parts the app shows apart (ADR 0042): the answer
// itself, each reply draft someone else will send, and the sources. The
// parts come from the answer after checkAnswer. The answer goes through the
// link rule again on its own (ADR 0037), so a cut can never pair a backtick
// or a bracket differently from how the whole answer was read. A draft is
// kept word for word: the app shows it inside a code block, where nothing is
// a link. A source is structured, not Markdown: the web and mobile apps
// read Markdown with different parsers, so the app writes each source's link
// itself, from a URL this file checked, and shows the rest as plain words.

/** One source: a link on one of the team's hosts with its label, when the item has one, and the item's other words. */
export interface Source { text: string; label?: string; url?: string }

export interface Layout {
  /** The answer without its drafts and its sources list. */
  answer: string;
  /** Each ```draft block's content, without the fence. */
  drafts: string[];
  /** Each item of the closing "Sources" list. */
  sources: Source[];
}

/** At most this many drafts and sources are shown apart; more stay in the answer. */
const maxDrafts = 5;
const maxSources = 30;

const sourcesHeading = /^ {0,3}(?:#{1,6}[ \t]*)?(?:\*\*|__)?Sources[ \t]*:?(?:\*\*|__)?[ \t]*:?[ \t]*$/i;
const listItem = /^ {0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+(\S.*)$/;
const draftOpener = /^```draft[ \t]*$/;

/** The line numbers that open or close a fence, or sit inside one, as Rocket.Chat reads a fence: at the start of a line. */
function insideFences(lines: string[]): Set<number> {
  const inside = new Set<number>();
  let open = -1;
  lines.forEach((line, index) => {
    if (!line.startsWith("```")) {
      if (open !== -1) inside.add(index);
      return;
    }
    if (open === -1) open = index;
    else {
      for (let at = open; at <= index; at += 1) inside.add(at);
      open = -1;
    }
  });
  return inside;
}

/**
 * What became of the answer's last "Sources" heading outside code, by line of
 * the checked text: none; taken out with its list as the sources, or alone
 * when the model wrote nothing after it (`endLine` is the heading); or left
 * in the answer, either with no list but the model's own words after it (its
 * paragraph, or a code block or draft, ends at `endLine`) or with more than
 * maxSources items (the list ends at `endLine`).
 */
export type SourcesSection =
  | { kind: "none" }
  | { kind: "extracted" | "retained-non-list" | "retained-oversized"; headingLine: number; endLine: number };

/** The last "Sources" heading outside code, and the list items right after it. */
function lastSources(lines: readonly string[], code: ReadonlySet<number>, keep: readonly boolean[]): { heading: number; items: number[] } | undefined {
  let heading = -1;
  lines.forEach((line, index) => { if (keep[index] === true && !code.has(index) && sourcesHeading.test(line)) heading = index; });
  if (heading === -1) return undefined;
  let at = heading + 1;
  while (at < lines.length && (lines[at] ?? "").trim() === "") at += 1;
  const items: number[] = [];
  while (at < lines.length && !code.has(at) && listItem.test(lines[at] ?? "")) items.push(at++);
  return { heading, items };
}

/** The last line of the paragraph after a heading with no list: up to the next blank line or code, or the heading itself. */
function paragraphEnd(lines: readonly string[], code: ReadonlySet<number>, heading: number): number {
  let at = heading + 1;
  while (at < lines.length && (lines[at] ?? "").trim() === "") at += 1;
  let end = heading;
  while (at < lines.length && !code.has(at) && (lines[at] ?? "").trim() !== "") end = at++;
  return end;
}

/**
 * Where what the model wrote under a heading with no list ends: the last line
 * of the paragraph after it, or the heading itself when a code block or a
 * draft comes first. Undefined when the model wrote nothing after it: only
 * blank lines, fence markers with nothing inside, and the engine's own
 * unverified note, which checkAnswer adds and the model never wrote.
 */
function modelSectionEnd(lines: readonly string[], code: ReadonlySet<number>, heading: number): number | undefined {
  const written = lines.slice(heading + 1).some((line) => line.trim() !== "" && !line.startsWith("```") && line.trim() !== unverifiedNote);
  return written ? paragraphEnd(lines, code, heading) : undefined;
}

/**
 * The text's last "Sources" heading outside code when the model wrote
 * something but no list after it, so the answer keeps it as the model wrote
 * it: its line and the last line of the paragraph after it. The plain text
 * adds a missing source as a bullet there rather than under a second heading
 * (service/sources.ts). A heading with nothing under it is never kept
 * (analyzeAnswerLayout).
 */
export function retainedSourcesSection(text: string): { headingLine: number; endLine: number } | undefined {
  const lines = text.split("\n");
  const code = insideFences(lines);
  const found = lastSources(lines, code, lines.map(() => true));
  if (found === undefined || found.items.length > 0) return undefined;
  const endLine = modelSectionEnd(lines, code, found.heading);
  return endLine === undefined ? undefined : { headingLine: found.heading, endLine };
}

/**
 * The parts of a checked answer. A draft is a fence opened by a line that is
 * exactly "```draft" and closed by a line that is exactly "```", with no
 * fence inside. The sources are the list right after the answer's last
 * "Sources" heading outside code. Anything that does not fit stays in the
 * answer, so a part the app cannot show apart is never lost.
 */
export function answerLayout(checked: string, linkHosts: ReadonlySet<string>): Layout {
  return analyzeAnswerLayout(checked, linkHosts).layout;
}

/** The answer's layout, and what became of its "Sources" section. */
export function analyzeAnswerLayout(checked: string, linkHosts: ReadonlySet<string>): { layout: Layout; sourcesSection: SourcesSection } {
  const lines = checked.split("\n");
  const code = insideFences(lines);
  const drafts: string[] = [];
  const keep = lines.map(() => true);

  // Fences pair as Rocket.Chat pairs them: a line starting with ``` opens one, and the next such line closes it.
  let open: number | undefined;
  lines.forEach((line, index) => {
    if (!line.startsWith("```")) return;
    if (open === undefined) { open = index; return; }
    const opener = open;
    open = undefined;
    const body = lines.slice(opener + 1, index).join("\n");
    if (drafts.length < maxDrafts && draftOpener.test(lines[opener] ?? "") && line.trim() === "```" && body.trim() !== "" && !body.includes("```")) {
      drafts.push(body);
      for (let at = opener; at <= index; at += 1) keep[at] = false;
    }
  });

  const sources: Source[] = [];
  let sourcesSection: SourcesSection = { kind: "none" };
  const last = lastSources(lines, code, keep);
  if (last !== undefined) {
    const { heading, items } = last;
    const found = items.flatMap((item) => sourcesOf(linkSafe(listItem.exec(lines[item] ?? "")?.[1] ?? "", linkHosts), linkHosts));
    // A heading shows only with something under it: one the model wrote nothing after is cut like a list with no item.
    const written = items.length > 0 ? items.at(-1) : modelSectionEnd(lines, code, heading);
    const endLine = written ?? heading;
    if (items.length === 0 && written !== undefined) sourcesSection = { kind: "retained-non-list", headingLine: heading, endLine };
    else if (found.length > maxSources) sourcesSection = { kind: "retained-oversized", headingLine: heading, endLine };
    else {
      sources.push(...found);
      for (let line = heading; line <= endLine; line += 1) keep[line] = false;
      sourcesSection = { kind: "extracted", headingLine: heading, endLine };
    }
  }

  return { layout: { answer: linkSafe(kept(lines, keep), linkHosts), drafts, sources }, sourcesSection };
}

/** A Markdown link with a plain label and a URL with nothing a Markdown parser could read past; the scheme in any case, as the link rule allows. */
const markdownLink = /\[([^[\]\n]{1,300})\]\((https:\/\/[A-Za-z0-9.-]+(?:[/?#][A-Za-z0-9\-._~:/?#@&=%+,;]*)?)\)/gi;

/**
 * A source item as one source per link on the team's hosts, each with the
 * item's other words, such as "Ticket 1001" and "Open" from
 * "Open: [Ticket 1001](url), [Ticket 1002](url)". An item with no such link
 * is one source of words alone. The item has been through the link rule, so
 * a link off the team's hosts is already its label alone (ADR 0037).
 */
function sourcesOf(item: string, linkHosts: ReadonlySet<string>): Source[] {
  const links = [...item.matchAll(markdownLink)].filter((found) => allowedLink(found[2] ?? "", linkHosts));
  // Every part goes through the link rule again on its own, as the answer does.
  if (links.length === 0) return [{ text: linkSafe(item, linkHosts) }];
  // Taking the links out leaves their separators, such as the ":" and "," of "Open: [a](x), [b](y)"; they go too.
  const rest = links.reduce((text, found) => text.replace(found[0], " "), item)
    .replace(/(?:^|\s)[-–—·:,;|]+(?=\s|$)/gu, " ").replace(/[\s:,;·|–—-]+$/u, "").replace(/^[\s:,;·|–—-]+/u, "").replace(/\s+/g, " ");
  const text = linkSafe(rest, linkHosts);
  // A label goes through the rule as a link's label, not as prose: the app shows it as the link's text, where an
  // escaped dot would show its backslash. A label the rule leaves empty falls back to the URL, as a link the rule keeps does.
  return links.map((found) => ({ label: linkLabelSafe(found[1] ?? "", linkHosts) || (found[2] ?? ""), url: found[2] ?? "", text }));
}

/** The text without lines `from` to `to`, the blank lines around them made one, as a part cut from the answer. */
export function withoutLines(text: string, from: number, to: number): string {
  const lines = text.split("\n");
  return kept(lines, lines.map((_, index) => index < from || index > to));
}

/** The kept lines; where a part was cut out, the blank lines around it become one, and everything else is left exactly as it was. */
function kept(lines: string[], keep: boolean[]): string {
  const out: string[] = [];
  let cut = false;
  lines.forEach((line, index) => {
    if (keep[index] !== true) { cut = true; return; }
    if (cut && line.trim() === "" && (out.length === 0 || out.at(-1)?.trim() === "")) return;
    if (line.trim() !== "") cut = false;
    out.push(line);
  });
  while (out.length > 0 && out.at(-1)?.trim() === "") out.pop();
  while (out.length > 0 && out[0]?.trim() === "") out.shift();
  return out.join("\n");
}
