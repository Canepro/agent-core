import { sourcePage } from "./tools/docs.ts";
import { asRecord } from "./tools/http.ts";
import { weatherAttribution } from "./tools/weather.ts";

// Checks on the model's answer before the service posts it. The instructions
// ask for each of these; the code enforces them, because a model can ignore
// an instruction (ADR 0029).

/** One tool result of the run; `isError` is Mastra's own flag on the result chunk, when it set one. */
export interface ToolResult { tool: string; result: unknown; isError?: boolean | undefined }

export interface Checked {
  text: string;
  /** Citations that no tool returned in this conversation. */
  unverified: number;
  /** A skill's working note was removed. */
  notesRemoved: boolean;
  /** Links and URLs written as inline code because their target is not an allowed https host. */
  linksDisarmed: number;
  /** Images turned into links. */
  imagesRemoved: number;
}

/**
 * Removes a skill's working notes from the end of the answer. The
 * anti-AI-writing skill ends a draft with an "Anti-AI fixes" note, its
 * bullets and a "Dashes removed: N" count; they are for the writer, not the
 * reader. Only a trailing block of such paragraphs goes, so the answer's own
 * text and lists stay whatever they say.
 */
function withoutSkillNotes(text: string): { text: string; removed: boolean } {
  const paragraphs = text.split(/\n{2,}/);
  const note = (paragraph: string) => /^[\s#>*_-]*anti-ai fixes\b/i.test(paragraph) || /\bdashes removed:\s*\d+/i.test(paragraph);
  const bullets = (paragraph: string) => paragraph.split("\n").every((line) => /^\s*[-*]\s/.test(line));
  let start = paragraphs.length;
  while (start > 0 && (note(paragraphs[start - 1] ?? "") || bullets(paragraphs[start - 1] ?? ""))) start -= 1;
  // The trailing block must begin with the note itself, not with the answer's own list.
  while (start < paragraphs.length && !note(paragraphs[start] ?? "")) start += 1;
  if (start === paragraphs.length) return { text: text.trim(), removed: false };
  return { text: paragraphs.slice(0, start).join("\n\n").trim(), removed: true };
}

// A bare URL may hold [redacted_email] (ADR 0035), as the Markdown target of the same link does.
// The scheme in any case: HTTPS://... is a link too.
const url = /\[[^\]\n]{0,500}\]\((https?:\/\/[^)\s]+)\)|https?:\/\/(?:[^\s<>()[\]{}"'`]|\[redacted_email\])+/gi;
const bareLink = /https?:\/\/(?:[^\s<>()[\]{}"'`]|\[redacted_email\])+/gi;
// An issue or ticket reference (#1234, ticket 1234) and a long record id (15 to 20 digits), as some connectors return.
const reference = /(?:#|\b[Tt]ickets?\s+(?:#|number\s+)?)(\d{3,12})\b|\b(\d{15,20})\b/g;
const marker = " _(unverified)_";

/**
 * The run of `chars` at the end of `text`, found by one walk back from the
 * end: a pattern such as /[.,]+$/ retries at every character of a long run,
 * which is quadratic.
 */
function trailingRun(text: string, chars: string): string {
  let start = text.length;
  while (start > 0 && chars.includes(text[start - 1] ?? "")) start -= 1;
  return text.slice(start);
}
const citationEnd = ".,;:!?*_";

/** Every bare URL in the text, without the citation punctuation after it, as the unverified check reads one. */
export function bareUrls(text: string): string[] {
  return [...text.matchAll(bareLink)].map((found) => found[0].slice(0, found[0].length - trailingRun(found[0], citationEnd).length));
}

/** The URL as it is compared: without trailing punctuation, fragment or trailing slash. */
function bare(link: string): string {
  const trimmed = link.slice(0, link.length - trailingRun(link, citationEnd).length);
  const unfragmented = trimmed.includes("#") ? trimmed.slice(0, trimmed.indexOf("#")) : trimmed;
  return unfragmented.slice(0, unfragmented.length - trailingRun(unfragmented, "/").length);
}

/**
 * Marks every cited URL, issue or ticket reference and long record id
 * that does not appear in the evidence: what tools returned in this
 * conversation and what the user wrote.
 */
function markUnverified(text: string, evidence: string): { text: string; unverified: number } {
  let unverified = 0;
  // Whole URLs only: a cited .../pull/1 is not verified by a result that holds .../pull/12345.
  // Bare URLs are collected on their own too: in JSON, a Markdown link's "[" can be the array's,
  // and that match would swallow every URL before the link's "](".
  const known = new Set([...evidence.matchAll(url)].map((found) => bare(found[1] ?? found[0])));
  for (const found of evidence.matchAll(bareLink)) known.add(bare(found[0]));
  // A docs page's Markdown source, in a result stored before the docs tools gave page URLs, verifies that page.
  for (const link of [...known]) {
    const page = sourcePage(link);
    if (page !== undefined) known.add(bare(page));
  }
  const seen = (value: string) => known.has(value);
  const digits = (value: string) => new RegExp(`(?<!\\d)${value}(?!\\d)`).test(evidence);
  const references = (segment: string) => segment.replace(reference, (match: string, short: string | undefined, long: string | undefined) => {
    const value = short ?? long ?? "";
    if (digits(value)) return match;
    unverified += 1;
    return `${match}${marker}`;
  });
  let out = "";
  let last = 0;
  for (const found of text.matchAll(url)) {
    if (found.index < last) continue;
    out += references(text.slice(last, found.index));
    // A URL the link rule wrote as inline code is the whole span, and its marker goes after the closing backtick.
    const close = found[1] === undefined && text[found.index - 1] === "`" ? text.indexOf("`", found.index) : -1;
    if (close !== -1 && !text.slice(found.index, close).includes("\n")) {
      const code = text.slice(found.index, close);
      last = close + 1;
      // Every URL in the span is checked whole, up to the next space; one marker follows the span. Ticket references in it are marked as before.
      const unknown = code.split(/\s+/).filter((token) => /^https?:\/\//i.test(token) && !seen(bare(token))).length;
      unverified += unknown;
      out += `${references(code)}\`${unknown > 0 ? marker : ""}`;
      continue;
    }
    let match = found[0];
    let trailing = "";
    if (found[1] === undefined) {
      trailing = trailingRun(match, citationEnd);
      match = match.slice(0, match.length - trailing.length);
    }
    const link = found[1] ?? match;
    last = found.index + found[0].length;
    if (seen(bare(link))) out += match + trailing;
    else {
      unverified += 1;
      out += `${match}${marker}${trailing}`;
    }
  }
  out += references(text.slice(last));
  return { text: out, unverified };
}

// ---- Safe links (ADR 0037)
//
// Rocket.Chat loads an inline image for every reader with no click, and
// fetches a preview of every link in a message the app does not mark
// parseUrls: false. An answer is built from tool results that a customer or
// any GitHub user can write, so the answer is an output channel. Before it is
// posted, every image becomes a link, and a link stays clickable only when it
// is https on an exact host the team's tools link to. Any other link or URL is
// written as inline code: Rocket.Chat's message parser reads inline code as
// plain text, so it is neither a link nor an image and gets no preview.
//
// The scanner follows the dispatch of Rocket.Chat's message parser
// (packages/message-parser/src/grammar.pegjs at 8.9.0): a fenced code block
// at the start of a line, inline code, an escaped character, then links. It
// only has to make Rocket.Chat read its own output safely, so it escapes every
// backtick that does not pair, and a wrapped URL can never pair with one.

/**
 * Only characters Rocket.Chat keeps inside a link, so the link it reads ends
 * where the target ends: no parenthesis, bracket, "!", "*", quote, space or
 * backtick. "[redacted_email]" (ADR 0035) is the one bracketed form allowed.
 */
const allowedTarget = /^https:\/\/([A-Za-z0-9.-]+)(?:[/?#][A-Za-z0-9\-._~:/?#@&=%+,;]*)?$/i;

/** True when the target is https, on an allowed host exactly, with no port or credentials. */
export function allowedLink(target: string, hosts: ReadonlySet<string>): boolean {
  const host = allowedTarget.exec(target.replaceAll("[redacted_email]", "redacted"))?.[1]?.toLowerCase();
  if (host === undefined || !hosts.has(host)) return false;
  try {
    const parsed = new URL(target);
    return parsed.protocol === "https:" && parsed.hostname === host && parsed.port === "" && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

// The punctuation Rocket.Chat leaves out at the end of an autolinked URL.
const trailingExtra = ".,!%~*\"':;()=";
const schemeChar = /[A-Za-z0-9+.-]/;
// The only characters that end what Rocket.Chat's autolink reads from a host or a scheme on (AutoLinkURLBody): a space,
// a tab and a line break. It reads U+00A0, a form feed and the other characters \s matches into the URL, and tldts reads
// the whole of it.
const runBreak = /[ \t\r\n]/;
/**
 * True when a backtick right after this character starts inline code in every context Rocket.Chat reads: the start, a
 * space or a line break. A tab goes into a bold or italic run with what is before it (BoldPlainRun, ItalicPlainRun),
 * and U+00A0 into an autolinked URL (AutoLinkURLBody), so either can take the backtick with it.
 */
const apart = (char: string | undefined): boolean => char === undefined || char === " " || char === "\n" || char === "\r";
// One label of a host as Rocket.Chat's grammar reads it (DomainChar): any character but its spaces, a line break, and
// . , ! % ~ * " ' : ; ( ) = $ @ & + # ? \ / | > < ` [ ]. Its spaces are only a space, a tab and U+00A0.
const hostLabel = "[^ \\t\\n\\r\\u00a0.,!%~*\"':;()=$@&+#?\\\\/|><`[\\]]";
// A dotted name in prose, its dots plain or already escaped, at the start of a label, or a "localhost" (grammar.pegjs
// DomainName) wherever it starts. Whatever is before them, Rocket.Chat may start an autolink there: an escaped dot, a
// "#" after text, a mention, an emoticon such as ":P" or "O:3", a "+1" the phone rule gives back as text or a "word_"
// each end a token right before it, so only a whole mention or channel is left out (see proseHosts). A "localhost"
// that nothing links, such as the one in "mylocalhost#a", stays as written (see linksOn).
const proseHost = new RegExp(String.raw`(?<!${hostLabel})${hostLabel}+(?:\\?\.${hostLabel}+)+|[Ll][Oo][Cc][Aa][Ll][Hh][Oo][Ss][Tt](?!${hostLabel})`, "gu");
// The characters that end AutolinkedURL's look-ahead (grammar.pegjs): it links only when a "." or "://" comes first.
const guardStop = /[ \t\r\n:./@]/;
// The closers of inline and block KaTeX, with parenthesis or dollar syntax (grammar.pegjs Katex, KatexInline).
const katexCloser = /\\[)\]]|\$/;
// What could put a backtick into the rule's output: a backtick, or what the rule may write as code (a "scheme://"
// URL, a "localhost", or a link it refuses: "](", or a tag after "<").
const writesCode = /`|:\/\/|<|\]\(|localhost/iu;
// What ends a bold or italic plain run (grammar.pegjs BoldPlainRun, ItalicPlainRun), and a tab to err towards ending it.
const plainRunStop = /[ \t\u00a0*_~\n]/;
// What would carry a mention's or a channel's name on past where it seems to end, into a host or a URL.
const tokenGoesOn = new RegExp(String.raw`${hostLabel}|[/?#:@]`, "u");
// A character an allowed link's path may hold (allowedTarget), besides "[redacted_email]" (ADR 0035).
const targetChar = /[A-Za-z0-9\-._~:/?#@&=%+,;]/;
const redactedEmail = "[redacted_email]";
// What tldts and a browser's URL parser drop at a host's ends: the C0 controls and the space, up to U+0020.
const keptAtEnds = (char: string): boolean => char.charCodeAt(0) > 0x20;

/** A dotted name's labels, with the code units tldts drops taken out. */
function hostLabels(host: string): string[] {
  let kept = "";
  for (const char of host) if (keptAtEnds(char)) kept += char;
  return kept.split(/\\?\./);
}

/**
 * Whether Rocket.Chat's autolink could take this dotted name for a host (tldts: a public suffix, or an IPv4
 * address). It errs towards yes: a last label that is punycode, or that holds a letter and no ASCII digit, could be a
 * public suffix, as could four labels of digits, an IPv4 address. Any other name is left alone: every public suffix
 * holds a letter, so a version such as 7.1.0 or a "._" at a sentence's end does not link.
 */
function bareLinkable(host: string): boolean {
  const labels = hostLabels(host);
  if (labels.length === 4 && labels.every((label) => /^[0-9]+$/.test(label))) return true;
  const last = labels.at(-1) ?? "";
  return /^xn--/i.test(last) || (/\p{L}/u.test(last) && !/[0-9]/.test(last));
}

/** True when a browser's URL parser would read the name as an IPv4 address: one to four decimal or "0x" hex labels. */
function ipv4Shorthand(host: string): boolean {
  const labels = hostLabels(host);
  return labels.length <= 4 && labels.every((label) => /^(?:0x[0-9a-f]*|[0-9]+)$/i.test(label));
}

// What may close a version heading after its ":", such as "0.8.1:" or "**0.8.1:**": the punctuation Rocket.Chat
// leaves out at a URL's end, and an "_" that closes italics. None of it starts a port or a path.
const headingClose = `${trailingExtra}_`;

// An opener line longer than 100 characters is read as text here, which is the safe side.
const fence = /```[a-zA-Z0-9 _\-.]{0,96}\n/y;
const inlineCode = /`[^`\n]+`/y;
// A Markdown link's target after its "](", with one level of parentheses as Rocket.Chat allows.
const linkTarget = /([^\s()]+(?:\([^\s()]*\)[^\s()]*)*)\)/y;
const referenceDefinition = /[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*<?([^\s>]+)>?/y;
// A target Rocket.Chat or another Markdown renderer could read as a link: a scheme, or a host with a dot.
const urlLike = /^(?:[A-Za-z][A-Za-z0-9+.-]*:|[\w-]+(?:\.[\w-]+)+(?:[/?#:]|$))/;
// Tags are bounded, so a long line of "<a" cannot make the scan quadratic.
const pipeLink = /<([^\s<>|]+)\|([^<>\n|]+)>/y;
const angleLink = /<([A-Za-z][A-Za-z0-9+.-]*:[^\s<>]+)>/y;
const htmlImage = /<img\b[^>]{0,2000}>/iy;
const htmlLink = /<a\b([^>]{0,2000})>([\s\S]{0,2000}?)<\/a\s*>/iy;
const attribute = (tag: string, name: string): string | undefined => {
  const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(tag);
  return found?.[1] ?? found?.[2] ?? found?.[3];
};

/**
 * What a nested scan's input sits inside once the tags around it are gone, as an HTML <a> with no href leaves its
 * label in the text: whether a "*" or "_" is open on the line before it, whether KaTeX or block KaTeX could have
 * opened before it, and whether the rule's output may hold a backtick after it on the same line, or anywhere after it.
 * No URL run goes on into such a label: a space keeps it apart from text it touches.
 */
interface Outer { emphasis: boolean; katex: boolean; blockKatex: boolean; codeOnLine: boolean; codeLater: boolean }
const atStart: Outer = { emphasis: false, katex: false, blockKatex: false, codeOnLine: false, codeLater: false };
// What the scanner reads as markup in a nested scan's input (inline code, an escape, an image, a link or a tag), a "]"
// or "(" that could close a link's label or open its target with a "[" or "]" beside the tag, or a line break, after
// which it may read a line's start. An <a> label with none of these is plain text where it stands.
const labelMarkup = /[`\\![\]<(\n]/;

/** What a link the rule rewrote became, whether it is a refused link's label alone, and whether it is its target as code. */
interface Written { text: string; labelOnly: boolean; code?: boolean }
// Only the separators Rocket.Chat's parser itself splits on count as a space here: a character such as U+FEFF
// matches \s, yet the parser takes it into a host name.
/** True when a refused link's label can sit right after this character: the start, a space, a tab, a line break or an opening parenthesis. */
const apartBefore = (char: string | undefined): boolean => char === undefined || /[ \t\n(]/.test(char);
/** True when a refused link's label can sit right before input[at]: the end, a space, a tab, a line break, or a run of closing punctuation that ends at one or the end. */
const apartAfter = (text: string, at: number): boolean => /^[.,;:!?)]*(?:[ \t\n]|$)/.test(text.slice(at, at + 200));

/**
 * A refused link's label as plain words. Every markup character becomes a
 * space: replacing characters cannot assemble a new tag or link, as stripping
 * tags can. Then a word with "://", "www.", "localhost", or a dot or "@"
 * followed by anything but a space or closing punctuation becomes inline
 * code: whatever characters a renderer accepts in a host, a host has a dot
 * with more after it, so no piece of the label is a link.
 */
function refusedLabel(label: string): string {
  return label.replace(/[<>[\]()`*_~|\\!]/g, " ").split(/\s+/u).filter((word) => word !== "")
    .map((word) => /:\/\/|www\.|localhost|[.@][^\s.,;:!?)]/iu.test(word) ? `\`${word}\`` : word).join(" ");
}

/** Every "scheme://" URL in a run of text, up to a space, a tab or a line break, with the punctuation Rocket.Chat leaves out at its end. */
function schemeUrls(run: string): { start: number; end: number; url: string; trailing: string }[] {
  const found: { start: number; end: number; url: string; trailing: string }[] = [];
  let done = 0;
  for (let at = run.indexOf("://"); at !== -1; at = run.indexOf("://", Math.max(at + 3, done))) {
    let start = at;
    while (start > done && schemeChar.test(run[start - 1] ?? "")) start -= 1;
    if (start === at || run[at - 1] === "." || /\s/.test(run[at + 3] ?? " ")) continue;
    let end = at + 3;
    while (end < run.length && !runBreak.test(run[end] ?? "")) end += 1;
    const text = run.slice(start, end);
    const trailing = trailingRun(text, trailingExtra);
    found.push({ start, end, url: text.slice(0, text.length - trailing.length), trailing });
    done = end;
  }
  return found;
}

/**
 * Applies the link rule to the answer. `hosts` are the exact hosts the team's
 * tools link to; nothing in the request or the answer can add one. With
 * `inLabel` the text is a link's label, read as the rule reads the label of a
 * link it keeps (see labelText).
 */
function safeLinks(text: string, hosts: ReadonlySet<string>, inLabel = false): { text: string; linksDisarmed: number; imagesRemoved: number } {
  let linksDisarmed = 0;
  let imagesRemoved = 0;

  /** The target as inline code, which Rocket.Chat shows as text. */
  const disarm = (target: string): string => {
    linksDisarmed += 1;
    const inner = target.replace(/[`\n\r]/g, "");
    return inner === "" ? "" : `\`${inner}\``;
  };
  /**
   * The label of a link the rule keeps, as Rocket.Chat shows it: plain text, so a bare host in it keeps its dots, as
   * an escaped one would show its backslash. A URL off the allowed hosts in it still becomes code, an image becomes a
   * link, and no backtick or bracket is left to pair with anything around it.
   */
  const labelText = (label: string): string =>
    scan(label.replace(/`/g, "").replace(/!\[/g, "["), false, true).replace(/[[\]]/g, "").trim();
  /**
   * A link the answer wrote: kept when allowed. Otherwise its label as plain
   * words (refusedLabel) and no target at all; a link with no words in its
   * label, or the URL as its label, becomes the target as code.
   */
  const link = (label: string, target: string): Written => {
    const clean = label.replace(/`/g, "").replace(/!\[/g, "[");
    if (allowedLink(target, hosts)) {
      const shown = labelText(label);
      return { text: `[${shown === "" ? target.replace(/[[\]]/g, "") : shown}](${target})`, labelOnly: false };
    }
    const words = refusedLabel(label);
    if (words === "" || clean.trim() === target) return { text: disarm(target), labelOnly: false, code: true };
    linksDisarmed += 1;
    return { text: words, labelOnly: true };
  };
  /**
   * Plain text: every "scheme://" URL that is not allowed becomes code, with
   * the scheme and any word glued before it, as Rocket.Chat would autolink
   * it, and without the punctuation it leaves out at the end. Each "://" is
   * found once, so a long run of text is read in linear time.
   */
  const plain = (run: string, before: string | undefined, inLabel = false, joined = false): string => {
    let out = "";
    let done = 0;
    // Code the rule writes gets a space before it unless it starts the text or follows a space or a line break, so
    // Rocket.Chat starts inline code at its backtick and the rule reads it the same way on a second run (see apart).
    const space = (at: number) => (apart(at === 0 ? before : run[at - 1]) ? "" : " ");
    /**
     * Text between URLs. A bare host off the allowed hosts gets every dot escaped (proseHosts), in prose and in code
     * the rule turned back into text alike; a link's label is left as it is, since Rocket.Chat reads it as text and
     * would show the backslash. `joinedTo` is true when what follows the text goes on with no space between.
     */
    const between = (from: number, to: number, joinedTo: boolean): string => {
      const text = run.slice(from, to);
      return inLabel ? text : proseHosts(text, from === 0 ? before : run[from - 1], joinedTo);
    };
    for (const found of schemeUrls(run)) {
      out += between(done, found.start, true);
      if (allowedLink(found.url, hosts)) out += found.url + found.trailing;
      else out += `${space(found.start)}${disarm(found.url)}${found.trailing}`;
      done = found.end;
    }
    return out + between(done, run.length, joined);
  };

  /**
   * Every bare host in prose that Rocket.Chat could autolink and the allowed hosts do not hold, with each of its dots
   * escaped: its grammar reads "\." as a plain dot, and no host can hold a backslash, so the name shows as it was and
   * links nowhere. Every dot is escaped, as "a\.evil.com" would still link "evil.com"; one already escaped stays as it
   * is, so the rule can run twice. An allowed host keeps its link, with its path, when the whole of what Rocket.Chat
   * would link with it is an allowed link.
   *
   * The test leans to escaping. Rocket.Chat's autolink asks tldts, which drops the characters up to U+0020 at a
   * host's ends (as a browser's URL parser drops C0 controls), so "attacker.io" followed by a form feed still links.
   * A name is left alone only when, with those characters taken out, its last label could be no public suffix (see
   * bareLinkable), so a version such as 7.1.0 or v1.2 does not link.
   *
   * tldts reads the whole run up to a space, a tab or a line break, not only the name: the host after its last "@"
   * before a "/", or the host after a ":/". So a name whose run goes on with an "@" or a ":/", or goes on into the
   * next piece of the answer with no space between (`joined`), is escaped whatever its last label holds, and so is an
   * allowed host with one before or after it in its run. A name of one to four decimal or hex labels before a ":" or
   * "/" is escaped too, as a browser reads it as an IPv4 address. A "localhost", which has no dot to escape, becomes
   * inline code when its run goes on with an "@" or a ":/", or when a "." or "://" follows it in its run before any
   * ":", "/" or "@" (AutolinkedURL's look-ahead), as tldts ends its host at a "?" or "#" and reads "localhost#x.y" as
   * localhost; the dot right after it is escaped, as Rocket.Chat links "localhost." on its own. A "localhost" alone, or
   * with a port, does not link.
   *
   * Only a mention or a channel Rocket.Chat reads whole keeps its dots: an "@" or "#" at the start of the answer
   * (`before` undefined) or after a space, a tab, a line break, U+00A0 or "(", then ASCII letters, digits, ".", "_" and
   * "-" up to a character that no host or URL goes on with. Anything else before a name, a dot, an escaped dot, a "#"
   * after text, an "@" or "/" of an emoticon, can end a token right before it, so the name is read like any other.
   *
   * Each run is read once however many names it holds: its ends, the punctuation that closes it, its first and last
   * "@" or ":/" and the first character no allowed link may hold are kept as the scan moves through it, and only a
   * name that is itself an allowed host looks at what follows it. So a run such as "evil.com:evil.com:..." costs time
   * linear in its length.
   */
  const proseHosts = (text: string, before: string | undefined, joined: boolean): string => {
    const pattern = new RegExp(proseHost.source, "gu");
    let out = "";
    let done = 0;
    // The current run: where it starts and ends (at a space, a tab or a line break), where the punctuation at its end
    // starts, its first and last "@" or ":/", and the first character at or after `searched` that no allowed link
    // holds (or runEnd when there is none).
    let runStart = 0;
    let runEnd = -1;
    let trailingFrom = -1;
    let firstMark = -1;
    let lastMark = -1;
    let forbiddenAt = -1;
    let searched = -1;
    const runAt = (at: number): void => {
      if (at < runEnd) return;
      // The last run ended at a break before `at`, so this walk back and the walk on read each character once.
      runStart = at;
      while (runStart > 0 && !runBreak.test(text[runStart - 1] ?? "")) runStart -= 1;
      firstMark = -1;
      lastMark = -1;
      runEnd = runStart;
      while (runEnd < text.length && !runBreak.test(text[runEnd] ?? "")) {
        if (text[runEnd] === "@" || (text[runEnd] === ":" && text[runEnd + 1] === "/")) {
          if (firstMark === -1) firstMark = runEnd;
          lastMark = runEnd;
        }
        runEnd += 1;
      }
      trailingFrom = runEnd;
      while (trailingFrom > runStart && trailingExtra.includes(text[trailingFrom - 1] ?? "")) trailingFrom -= 1;
      forbiddenAt = -1;
      searched = runStart;
    };
    const forbiddenFrom = (at: number): number => {
      if (forbiddenAt >= at) return forbiddenAt;
      let index = Math.max(at, searched);
      while (index < runEnd) {
        if (targetChar.test(text[index] ?? "")) index += 1;
        else if (text.startsWith(redactedEmail, index)) index += redactedEmail.length;
        else break;
      }
      searched = index;
      forbiddenAt = index;
      return index;
    };
    // The first character at or after the last name that ends AutolinkedURL's look-ahead (guardStop), or text.length.
    // Names are read in order and no stop lies between a name and this one, so each character is read once.
    let stopAt = -1;
    /** True when AutolinkedURL's look-ahead from `at` meets a "." or a "://" before a ":", "/", "@" or a break. */
    const linksOn = (at: number): boolean => {
      if (stopAt < at) {
        stopAt = at;
        while (stopAt < text.length && !guardStop.test(text[stopAt] ?? "")) stopAt += 1;
      }
      return text[stopAt] === "." || text.startsWith("://", stopAt);
    };
    /** True when the name from `start` to `end` is a whole mention or channel Rocket.Chat reads as one. */
    const wholeToken = (start: number, end: number): boolean => {
      const sigil = text[start - 1];
      if (sigil !== "@" && sigil !== "#") return false;
      let from = start - 1;
      // The "@"s are no name's characters, so each is walked over once.
      if (sigil === "@") while (from > 0 && text[from - 1] === "@") from -= 1;
      const previous = from === 0 ? before : text[from - 1];
      if (previous !== undefined && !/[ \t\n\r\u00a0(]/.test(previous)) return false;
      // Only dots lie between one name and the next, and a name after a dot is no token, so this walk reads each
      // character once too.
      let nameEnd = start;
      while (nameEnd < text.length && /[0-9A-Za-z._-]/.test(text[nameEnd] ?? "")) nameEnd += 1;
      if (nameEnd < end || (sigil === "@" && text.slice(start, nameEnd).endsWith("__"))) return false;
      const next = text[nameEnd];
      return next === undefined ? !joined : !tokenGoesOn.test(next);
    };
    /**
     * True when a name a browser reads as IPv4 shorthand (127.1, 0x7f.1, 0.8.1) goes on with a "/" or a ":" that could
     * start its path or port. A ":" after decimal labels does not when it and the rest of the run are closing
     * punctuation (headingClose), as in a version heading such as "0.8.1:" or "**0.8.1:**". A hex label, a digit, a
     * letter, a "/" or an "@" after the ":" keeps the name escaped. The walk stops at the first other character, and
     * no name lies between a name and that character, so each one is read once.
     */
    const shorthandGoesOn = (host: string, end: number): boolean => {
      if (!ipv4Shorthand(host)) return false;
      if (text[end] === "/") return true;
      if (text[end] !== ":") return false;
      if (!hostLabels(host).every((label) => /^[0-9]+$/.test(label))) return true;
      let at = end;
      while (at < runEnd && headingClose.includes(text[at] ?? "")) at += 1;
      return at < runEnd;
    };
    for (let found = pattern.exec(text); found !== null; found = pattern.exec(text)) {
      const host = found[0];
      const start = found.index;
      const end = start + host.length;
      const dotted = host.includes(".");
      if ((dotted && !/(?<!\\)\./.test(host)) || wholeToken(start, end)) continue;
      runAt(start);
      const markBefore = firstMark !== -1 && firstMark < start;
      const markAfter = lastMark >= end || (joined && runEnd === text.length);
      if (!dotted) {
        // "localhost\." is what this rule writes for "localhost.", so a second run leaves it as the first run wrote it.
        const escapedDot = text.startsWith("\\.", end);
        if (markAfter || (text[end] !== "." && !escapedDot && linksOn(end))) {
          linksDisarmed += 1;
          const glue = apart(start === 0 ? before : text[start - 1]) ? "" : " ";
          out += `${text.slice(done, start)}${glue}\`${host}\``;
          done = end;
        } else if (text[end] === ".") {
          linksDisarmed += 1;
          out += `${text.slice(done, end)}\\`;
          done = end;
        }
        continue;
      }
      if (!markAfter && !bareLinkable(host) && !shorthandGoesOn(host, end)) continue;
      if (!markBefore && !markAfter && hosts.has(host.toLowerCase())) {
        // What Rocket.Chat would link with the host: all of its run after it, less the punctuation it leaves out at
        // the end. A ":" with more after it is a port, which no allowed link has.
        const linkedEnd = Math.max(end, trailingFrom);
        const port = text[end] === ":" && linkedEnd > end;
        if (!port && forbiddenFrom(end) >= linkedEnd && allowedLink(`https://${host}${text.slice(end, linkedEnd)}`, hosts)) {
          pattern.lastIndex = linkedEnd;
          continue;
        }
      }
      linksDisarmed += 1;
      out += text.slice(done, start) + host.replace(/(?<!\\)\./g, "\\.");
      done = end;
    }
    return out + text.slice(done);
  };

  /**
   * `inLabel` is true when the input is a link's label, and every nested scan of it reads text in that label too;
   * `before` is the character before the input, undefined at the start of the answer; `joinedEnd` is true when what
   * follows the input goes on with no space between, as it may after a nested scan's input; `outer` is what the input
   * sits inside in the text around it.
   */
  function scan(input: string, blocks: boolean, inLabel = false, before?: string, joinedEnd = false, outer: Outer = atStart): string {
    let out = "";
    let pending = "";
    // Written-output state (ADR 0037): track line start, spoiler blocks, emphasis on the current line, KaTeX openers,
    // URL runs, and the last two characters on `out` and `pending` in O(1) per character, so dropped tags never hide
    // a line start, spoiler, emphasis, or math opener from the scanner. `out` itself is never read back.
    type LineState = "empty" | "pipe1" | "pipe2" | "closed" | "other";
    interface ScanState { line: LineState; spoiler: boolean; emphasis: boolean; katex: boolean; blockKatex: boolean }
    const track = (state: ScanState, text: string, prev: string | undefined): void => {
      let prevCh = prev;
      for (const ch of text) {
        if (ch === "\n") {
          if (blocks) {
            if (state.spoiler && state.line === "empty") state.spoiler = false;
            else if (!state.spoiler && state.line === "pipe2") state.spoiler = true;
          }
          state.line = "empty";
          state.emphasis = false;
        } else {
          if (state.line === "empty" && ch === "|") state.line = "pipe1";
          else if (state.line === "pipe1" && ch === "|") {
            if (blocks && state.spoiler) { state.spoiler = false; state.line = "closed"; }
            else state.line = "pipe2";
          } else {
            state.line = "other";
          }
          if (ch === "*" || ch === "_") state.emphasis = true;
          else if (ch === "$") {
            state.katex = true;
            if (prevCh === "$") state.blockKatex = true;
          } else if (prevCh === "\\" && (ch === "(" || ch === "[")) {
            state.katex = true;
            if (ch === "[") state.blockKatex = true;
          }
        }
        prevCh = ch;
      }
    };
    let outUrl = false;
    let outTail = "";
    const outState: ScanState = {
      line: before === undefined || before === "\n" ? "empty" : "other",
      spoiler: false,
      emphasis: outer.emphasis,
      katex: outer.katex,
      blockKatex: outer.blockKatex,
    };
    let pendingLast: string | undefined;
    const curState: ScanState = { ...outState };
    const appendPending = (text: string): void => {
      if (text === "") return;
      const prev = pendingLast ?? outTail.at(-1) ?? before;
      pending += text;
      pendingLast = text[text.length - 1];
      track(curState, text, prev);
    };
    const write = (text: string): void => {
      if (text === "") return;
      const prev = outTail === "" ? before : outTail[outTail.length - 1];
      out += text;
      track(outState, text, prev);
      const read = `${outTail}${text}`;
      for (let at = 0; at < read.length; at += 1) {
        if (runBreak.test(read[at] ?? "")) outUrl = false;
        else if (read.startsWith("://", at)) outUrl = true;
      }
      outTail = read.slice(-2);
    };
    const emphasisOpen = (): boolean => curState.emphasis;
    const katexOpen = (): boolean => curState.katex;
    const blockKatexOpen = (): boolean => curState.blockKatex;
    const atOutputLineStart = (): boolean => curState.line === "empty";
    const lastWritten = (): string | undefined => pendingLast ?? outTail.at(-1) ?? before;
    // Removing a tag between two adjacent pieces must never fuse them into an HTML tag, escape, KaTeX opener, spoiler,
    // image, link, reference definition, or code fence that plain() would not re-parse.
    const needsTagGap = (prev: string | undefined, next: string | undefined): boolean => {
      if (prev === undefined || next === undefined || runBreak.test(next)) return false;
      return prev === "<" || prev === "\\"
        || (prev === "$" && next === "$")
        || (prev === "|" && next === "|")
        || (prev === "!" && next === "[")
        || (prev === "]" && (next === "(" || next === "[" || next === ":"))
        || (prev === "`" && next === "`");
    };
    /**
     * True when the run the next character is in holds a "scheme://" as written: in the text waiting to be written or,
     * with no space, tab or line break in that text, back through what was written before it. A link the rule wrote
     * (Markdown, angle, pipe or HTML, or an image's link) puts its URL in `out` and leaves `pending` empty, and
     * Rocket.Chat's autolink reads on through the written link into a glued span. The input alone would not do: an
     * <a href> or <img> tag holds a space after its name, and its attributes may hold more, where the link written in
     * its place has none. This errs towards yes, as a URL inside a link Rocket.Chat reads as a link counts too.
     */
    const urlOpen = (): boolean => {
      const runStart = Math.max(pending.lastIndexOf(" "), pending.lastIndexOf("\t"), pending.lastIndexOf("\n"), pending.lastIndexOf("\r"));
      if (runStart !== -1) return pending.includes("://", runStart + 1);
      return pending.includes("://") || outUrl || `${outTail}${pending.slice(0, 2)}`.includes("://");
    };
    // The next "]" and line break, found once and reused, so a long line of "[" is read in linear time.
    const next = { "]": -1, "\n": -1 };
    const after = (char: "]" | "\n", from: number): number => {
      if (next[char] < from) {
        const at = input.indexOf(char, from);
        next[char] = at === -1 ? Infinity : at;
      }
      return next[char];
    };
    // The first place at or after the last one asked for that could put a backtick in the output (writesCode), found
    // once: places are asked for in order, so each character is read once.
    let codeAt = -1;
    /**
     * True when the rule's output may hold a backtick from `from` on: before the next line break, or anywhere after it
     * when block KaTeX may be open, and after the input when the text around it may.
     */
    const codeFollows = (from: number, anywhere: boolean): boolean => {
      if (codeAt < from) {
        const pattern = new RegExp(writesCode.source, "giu");
        pattern.lastIndex = from;
        codeAt = pattern.exec(input)?.index ?? Infinity;
      }
      if (anywhere) return codeAt !== Infinity || outer.codeLater;
      const lineEnd = after("\n", from);
      return codeAt < lineEnd || (lineEnd === Infinity && outer.codeOnLine);
    };
    // Every "[" before one "](" tries the same target; its result is kept, so a long target is read once.
    const targets = new Map<number, RegExpExecArray | null>();
    const targetAt = (from: number): RegExpExecArray | null => {
      if (!targets.has(from)) targets.set(from, at(linkTarget, from));
      return targets.get(from) ?? null;
    };
    const labelEnd = (from: number): number => {
      const close = after("]", from);
      return close === Infinity || after("\n", from) < close ? -1 : close;
    };
    const emit = (written: string | Written, end?: number, last = false) => {
      const labelOnly = typeof written !== "string" && written.labelOnly && end !== undefined;
      let piece = typeof written === "string" ? written : written.text;
      // A link's target written as code gets a space before it, as code the rule writes in prose does (plain).
      // `joined`: whether the pending text runs on into what is written next with no space between, so that
      // Rocket.Chat's autolink would read on into it: an empty piece is taken as joined, unless it ends the input.
      const padCode = typeof written !== "string" && written.code === true && piece !== "" && !apart(pendingLast ?? outTail.at(-1) ?? before);
      const lead = padCode || (labelOnly && !apartBefore(pendingLast ?? outTail.at(-1))) ? " " : piece.charAt(0);
      const joined = lead === "" ? !last || joinedEnd : !runBreak.test(lead);
      write(plain(pending, outTail.at(-1) ?? before, inLabel, joined));
      pending = "";
      pendingLast = undefined;
      if (padCode) piece = ` ${piece}`;
      // A label left alone must not join what is beside it into the refused host or URL, as "[attacker](url).com"
      // would become "attacker.com": a space keeps it apart on each side, unless a space or plain punctuation already does.
      if (labelOnly) {
        if (!apartBefore(outTail.at(-1))) piece = ` ${piece}`;
        if (!apartAfter(input, end)) piece = `${piece} `;
      }
      write(outTail.endsWith("\\") && piece.startsWith("`") ? ` ${piece}` : piece);
      Object.assign(curState, outState);
    };
    const at = (pattern: RegExp, index: number): RegExpExecArray | null => { pattern.lastIndex = index; return pattern.exec(input); };
    /**
     * A code span's content read as prose, after `previous` and running on into what follows it when `joined`. When
     * KaTeX could have taken the span's opening backtick, each closer ends a piece, so no code the rule writes holds
     * a closer with text after it that Rocket.Chat would read as prose once the math ends.
     */
    const asProse = (content: string, previous: string | undefined, joined: boolean, math: boolean): string => {
      if (!math) return scan(content, false, inLabel, previous, joined);
      let written = "";
      let from = 0;
      for (const closer of content.matchAll(new RegExp(katexCloser.source, "g"))) {
        const to = closer.index + closer[0].length;
        written += scan(content.slice(from, to), false, inLabel, from === 0 ? previous : content[from - 1], true);
        from = to;
      }
      return written + scan(content.slice(from), false, inLabel, from === 0 ? previous : content[from - 1], joined);
    };
    /**
     * An inline code span, kept as code where Rocket.Chat reads it as code, otherwise turned into text that goes
     * through the whole rule. Rocket.Chat may not start inline code at the span's opening backtick, though this scanner
     * pairs it (grammar.pegjs):
     * - inside bold or italic, a plain run takes a backtick that follows text (BoldPlainRun, ItalicPlainRun), so with a
     *   "*" or "_" earlier on the line and anything but a space, a line break, U+00A0 or "* _ ~" before it;
     * - an autolinked URL reads on through a backtick (AutoLinkURLBody), and an address's local part may hold one
     *   (LocalPartChar), so after text in a run that holds a "scheme://" as written (urlOpen), or when the span holds
     *   an "@"; any other name joined to the span is escaped already (proseHosts, `joined`);
     * - inline or block KaTeX takes any character up to its closer, so after an opener anywhere before the span, when
     *   the span holds a closer.
     * Inside an HTML <a> label these tests read the text around the tag too (Outer). Such a span stays code only when
     * the rule, reading its content as prose beside what is really around it, would change nothing, and Rocket.Chat
     * pairs the backticks after it as this scanner does. Code that holds a URL off the allowed hosts always becomes
     * text, so that URL gets its own code.
     * Text that touches the span's content gets a space between (apart), so no host forms across its edge and the
     * code the rule writes starts where Rocket.Chat starts inline code; code at the content's edge needs none unless
     * Rocket.Chat could take its backtick. A span the rule wrote reads back the same, so a second run changes nothing.
     */
    const codeSpan = (span: string, index: number): string => {
      const content = span.slice(1, -1);
      // What the span follows as written: the text waiting to be written, or what was written last.
      const previous = pendingLast ?? outTail.at(-1) ?? before;
      const following = input[index + span.length];
      const touchesAfter = following === undefined ? joinedEnd : !apart(following);
      const offHost = schemeUrls(content).some((url) => !allowedLink(url.url, hosts));
      const math = katexOpen() && katexCloser.test(content);
      const glued = !apart(previous);
      const address = glued && content.includes("@");
      const linked = glued && urlOpen();
      const emphasis = glued && !/[*_~\u00a0]/.test(previous ?? "") && emphasisOpen();
      const taken = math || address || linked || emphasis;
      if (!offHost && !taken) return span;
      // Whatever took the opening backtick may end inside the span, and Rocket.Chat then opens code at the closing
      // backtick and pairs it with the next one, so every later span on the line pairs differently. Only a bold or
      // italic plain run whose content holds nothing that ends it surely takes the closing backtick too. Any other
      // span stays code only when no backtick can follow it on its line, or anywhere after it while block KaTeX may
      // be open; otherwise it becomes text, which leaves no backtick to pair.
      const covered = !math && !address && !linked && !plainRunStop.test(content);
      const counted = linksDisarmed;
      const countedImages = imagesRemoved;
      if (!offHost && (covered || !codeFollows(index + span.length, math && blockKatexOpen()))
        && asProse(content, previous, touchesAfter, math) === content && linksDisarmed === counted && imagesRemoved === countedImages) return span;
      linksDisarmed = counted;
      imagesRemoved = countedImages;
      let inner = asProse(content, glued ? " " : previous, false, math);
      // At the answer's own start or end, the space the span held goes, as checkAnswer trims the answer it reads.
      if (previous === undefined) inner = inner.trimStart();
      if (following === undefined && !joinedEnd) inner = inner.trimEnd();
      const written = `${glued && (taken || !inner.startsWith("`")) ? " " : ""}${inner}${touchesAfter && !inner.endsWith("`") ? " " : ""}`;
      if (written === span) {
        linksDisarmed = counted;
        imagesRemoved = countedImages;
      }
      return written;
    };
    let index = 0;
    while (index < input.length) {
      const char = input[index] ?? "";
      const lineStart = atOutputLineStart();
      let found: RegExpExecArray | null;
      if (blocks && lineStart && !curState.spoiler && char === "`" && (found = at(fence, index)) !== null) {
        const body = index + found[0].length;
        const close = input.indexOf("```", body);
        // Rocket.Chat's code block needs at least one line before the closing fence.
        if (close - 1 > body && input[close - 1] === "\n") {
          emit(input.slice(index, close + 3));
          index = close + 3;
          continue;
        }
      }
      if (blocks && lineStart && (found = at(referenceDefinition, index)) !== null && urlLike.test(found[2] ?? "")) {
        const target = found[2] ?? "";
        emit(`[${(found[1] ?? "").replace(/`/g, "")}]: ${allowedLink(target, hosts) ? target : disarm(target)}`);
        index += found[0].length;
        continue;
      }
      if (char === "`") {
        found = at(inlineCode, index);
        if (found === null) appendPending("\\`");
        else emit(codeSpan(found[0], index));
        index += found === null ? 1 : found[0].length;
        continue;
      }
      if (char === "\\" && /[*_~`#.]/.test(input[index + 1] ?? "")) {
        appendPending(input.slice(index, index + 2));
        index += 2;
        continue;
      }
      if (char === "!") {
        // A run of "!" before "[" goes whole, so no "!" is left to make the link an image.
        let end = index;
        while (input[end] === "!") end += 1;
        if (input[end] === "[") {
          const close = labelEnd(end + 1);
          if (close !== -1 && (input[close + 1] === "(" || input[close + 1] === "[")) imagesRemoved += 1;
        } else appendPending(input.slice(index, end));
        index = end;
        continue;
      }
      if (char === "[") {
        const close = labelEnd(index + 1);
        if (close !== -1 && input[close + 1] === "(" && (found = targetAt(close + 2)) !== null) {
          const end = close + 2 + found[0].length;
          emit(link(input.slice(index + 1, close), found[1] ?? ""), end);
          index = end;
          continue;
        }
      }
      if (char === "<") {
        if ((found = at(pipeLink, index)) !== null && urlLike.test(found[1] ?? "")) emit(link(found[2] ?? "", found[1] ?? ""), index + found[0].length);
        else if ((found = at(angleLink, index)) !== null) emit(link("", found[1] ?? ""));
        else if ((found = at(htmlImage, index)) !== null) {
          imagesRemoved += 1;
          const source = attribute(found[0], "src");
          const end = index + found[0].length;
          if (source !== undefined) emit(link(attribute(found[0], "alt") ?? "image", source), end);
          else if (found[0].includes("\n") && !atOutputLineStart()) appendPending("\n");
          else if (needsTagGap(lastWritten(), input[end])) appendPending(" ");
        } else if ((found = at(htmlLink, index)) !== null) {
          const target = attribute(found[1] ?? "", "href");
          const tagLabel = (found[2] ?? "").replace(/<[^>]*>/g, "");
          const end = index + found[0].length;
          if (target !== undefined) emit(link(tagLabel, target), end);
          // With no href the label stays in the text where the tag was. A label with no markup is plain text there, so
          // it joins the text waiting to be written, and a host or URL split across the tag is read whole, while
          // dropped tag boundaries still never fuse tokens into a new tag, escape, KaTeX opener, spoiler or link.
          else if (!labelMarkup.test(tagLabel)) {
            if (tagLabel === "") {
              if (found[0].includes("\n") && !atOutputLineStart()) appendPending("\n");
              else if (needsTagGap(lastWritten(), input[end])) appendPending(" ");
            } else {
              if (found[0].includes("\n") && !atOutputLineStart()) appendPending("\n");
              else if (needsTagGap(lastWritten(), tagLabel.charAt(0))) appendPending(" ");
              appendPending(tagLabel);
              if (needsTagGap(tagLabel.at(-1), input[end])) appendPending(" ");
            }
          } else {
            // Any other label is read on its own, inside whatever is open around the tag, and inside the link label the
            // tag sits in, if any. A space keeps it apart from text it touches on either side, so no host or URL forms
            // across the tag that neither scan reads whole.
            const previous = pendingLast ?? outTail.at(-1) ?? before;
            const spaceBefore = previous !== undefined && !runBreak.test(previous) && !runBreak.test(tagLabel.charAt(0));
            const spaceAfter = !runBreak.test(tagLabel.at(-1) ?? "") && (end === input.length ? joinedEnd : !apartAfter(input, end));
            const around: Outer = {
              emphasis: emphasisOpen(), katex: katexOpen(), blockKatex: blockKatexOpen(),
              codeOnLine: codeFollows(end, false), codeLater: codeFollows(end, true),
            };
            const safeTagLabel = tagLabel.replace(/<(?=[^\s<>])/g, "< ");
            const inner = scan(safeTagLabel, false, inLabel, spaceBefore ? " " : previous, !spaceAfter, around);
            emit(`${spaceBefore ? " " : ""}${inner}${spaceAfter ? " " : ""}`, end);
          }
        }
        if (found !== null) {
          index += found[0].length;
          continue;
        }
      }
      appendPending(char);
      index += 1;
    }
    emit("", undefined, true);
    return out;
  }

  // Rocket.Chat ends a line at CR LF, LF or CR; one form keeps this scanner's lines the same as its own.
  const lines = text.replace(/\r\n?/g, "\n");
  const scanned = withoutImages(inLabel ? labelText(lines) : scan(lines, true));
  return { text: scanned.text, linksDisarmed, imagesRemoved: imagesRemoved + scanned.removed };
}

/**
 * The last guard: no "![" in the text at all, in code too, so no image
 * syntax survives a rewrite, a "!" left beside a link the rule wrote, or a
 * code fence Rocket.Chat reads as text (one inside a "||" spoiler block).
 */
function withoutImages(text: string): { text: string; removed: number } {
  let removed = 0;
  return { text: text.replace(/!+\[/g, () => { removed += 1; return "["; }), removed };
}

/** The link rule alone, for text the service posts that no model wrote directly but a model shaped, such as a reproduction's result (ADR 0034). */
export function linkSafe(text: string, linkHosts: ReadonlySet<string>): string {
  return withoutImages(safeLinks(text, linkHosts).text).text;
}

/**
 * The link rule for a link's label on its own, such as a source's label the app shows as a link's text: exactly the
 * label the rule writes for a link it keeps. A bare host in it keeps its dots, so "Rocket.Chat" shows as written; a
 * URL off the allowed hosts still becomes code, and no image, backtick or bracket is left.
 */
export function linkLabelSafe(label: string, linkHosts: ReadonlySet<string>): string {
  return withoutImages(safeLinks(label, linkHosts, true).text).text;
}

/**
 * MET Norway's CC BY 4.0 license requires visible credit to MET Norway and a
 * clickable license URL in every delivered answer built from weather_get data.
 * Enforced by construction after final cleaning: always append the exact fixed
 * credit line unless the cleaned text already ends with that exact standalone
 * line (no presence heuristics that code spans or markup can fool).
 */
function usedWeatherData(results: ToolResult[]): boolean {
  return results.some((entry) => {
    if (entry.tool !== "weather_get") return false;
    const record = asRecord(entry.result);
    return record["error"] === undefined && typeof record["attribution"] === "string";
  });
}

/**
 * Drops a whole line only when its trimmed text is character-for-character equal
 * to our own canonical MET Norway attribution line. Never trims, collapses, or
 * alters any neighbouring blank lines or other content in the model's text.
 */
function withoutExactWeatherCredit(text: string, creditLine: string): string {
  return text
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed !== weatherAttribution && trimmed !== creditLine;
    })
    .join("\n");
}

/** The line checkAnswer ends an answer with when it marked a citation unverified: the engine's words, never the model's. */
export const unverifiedNote = "_Sources marked unverified did not come from any tool in this conversation, so I could not check them._";

export function checkAnswer(answer: string, results: ToolResult[], evidence: string, linkHosts: ReadonlySet<string>): Checked {
  const cleaned = withoutSkillNotes(answer);
  const safe = safeLinks(cleaned.text, linkHosts);
  const marked = markUnverified(safe.text.trim(), evidence);
  const note = marked.unverified > 0 ? `\n\n${unverifiedNote}` : "";
  // The markers add no "!" or "[", so the text keeps the guard; it runs again on what is posted.
  let text = withoutImages(`${marked.text}${note}`).text;
  let linksDisarmed = safe.linksDisarmed;
  let imagesRemoved = safe.imagesRemoved;
  if (usedWeatherData(results)) {
    const safeCredit = safeLinks(weatherAttribution, linkHosts);
    const creditLine = withoutImages(safeCredit.text).text;
    const stripped = withoutExactWeatherCredit(marked.text, creditLine);
    const body = withoutImages(`${stripped}${note}`).text;
    linksDisarmed += safeCredit.linksDisarmed;
    imagesRemoved += safeCredit.imagesRemoved;
    text = withoutImages(body === "" ? creditLine : `${body}\n\n${creditLine}`).text;
  }
  return { text, unverified: marked.unverified, notesRemoved: cleaned.removed, linksDisarmed, imagesRemoved };
}
