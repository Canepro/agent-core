import { allowedLink, bareUrls, linkLabelSafe, linkSafe, type ToolResult } from "./checks.ts";
import { retainedSourcesSection, type Source } from "./layout.ts";
import { toolFailure } from "./run-reply.ts";
import { currentMatcher } from "./secrets/registered.ts";
import { sourcePage } from "./tools/docs.ts";
import { asArray, asRecord } from "./tools/http.ts";
import { safePrefix } from "./tools/visible.ts";

// The sources an answer shows come from what the run read, not only from the
// model's closing "Sources" list: docs pages and release notes read by tag
// follow the model's own sources (ADR 0042). The model may still
// order its sources or add others; it is no longer the only thing that keeps
// the Sources strip on screen. A docs_search hit the run never opened is not
// a source, as an excerpt is not the page. These sources are added after
// checkAnswer, so each URL is checked here on its own (ADR 0037), and each
// label is built from tool output, which is untrusted, through
// sanitizeSourceLabel. No URL is ever shortened: one too long is left out.

/** The most sources a reply shows once the run's own are added; the model's own list is kept whole. */
export const maxEngineSourcesTotal = 8;
/** The longest label the run writes for a source, in UTF-16 units. */
export const maxSourceLabelChars = 80;
/** The longest URL, in UTF-8 bytes, the run adds as a source; a longer one is left out, never cut. */
export const maxEngineSourceUrlBytes = 1024;

/**
 * The key two links to one page share, or undefined for anything but a plain
 * https URL: no fragment, a docs Markdown source as its page, no trailing
 * slash. The host is lower case; the path keeps its case and the query stays.
 */
export function canonicalSourceUrl(raw: string): string | undefined {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return undefined; }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return undefined;
  parsed.hash = "";
  const page = sourcePage(parsed.href);
  if (page !== undefined) parsed = new URL(page);
  // One walk back from the end: a pattern such as /\/+$/ retries at every slash of a long run, which is quadratic.
  const path = parsed.pathname;
  let end = path.length;
  while (end > 1 && path[end - 1] === "/") end -= 1;
  return `${parsed.protocol}//${parsed.hostname}${path.slice(0, end)}${parsed.search}`;
}

/**
 * A label as plain words: no URL, image or markup character, one line, at
 * most maxSourceLabelChars UTF-16 units without splitting a surrogate pair.
 * Empty when nothing is left or the link rule, reading it as a link's label,
 * would still change it. A link's label is not autolinked, so the rule leaves
 * a bare name's dots alone there, and a title such as "Deploy Rocket.Chat
 * with Docker" stays one.
 */
export function sanitizeSourceLabel(raw: string): string {
  const cleaned = raw.replace(/https?:\/\/\S+/gi, " ").replace(/!\[/g, " ").replace(/[[\]()<>`*_~|\\!\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
  const label = cleaned.length <= maxSourceLabelChars ? cleaned : safePrefix(cleaned, maxSourceLabelChars).trimEnd();
  return label !== "" && linkLabelSafe(label, new Set()) === label ? label : "";
}

/** The allowed URLs a source of the model's closing list links to: its link, and every bare one in its words outside inline code. */
export function modelSourceUrls(source: Source, linkHosts: ReadonlySet<string>): string[] {
  const urls = source.url !== undefined && allowedLink(source.url, linkHosts) ? [source.url] : [];
  if (source.text !== "") urls.push(...bareUrls(source.text.replace(/`[^`\n]+`/g, " ")).filter((url) => allowedLink(url, linkHosts)));
  return urls;
}

/** A page's own title: Markdown frontmatter's title, or its first top-level heading outside code. */
function pageTitle(text: string): string | undefined {
  const lines = text.split("\n");
  if (lines[0]?.trim() === "---") {
    for (let at = 1; at < lines.length && lines[at]?.trim() !== "---"; at += 1) {
      const title = /^title:[ \t]*(.+)$/.exec(lines[at] ?? "")?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
      if (title !== undefined && title !== "") return title;
    }
  }
  let code = false;
  for (const line of lines) {
    if (line.startsWith("```")) code = !code;
    else if (!code) {
      const heading = /^#[ \t]+(.+)$/.exec(line)?.[1];
      if (heading !== undefined) return heading;
    }
  }
  return undefined;
}

/** A path segment or forum slug as words, still percent-encoded: nothing here decodes what a tool returned. */
const humanized = (segment: string): string => segment.replace(/\.md$/i, "").replace(/[-_]+/g, " ");

/** Words the URL itself gives: a forum topic's slug, or a page's last path segment. */
function urlWords(url: URL): string | undefined {
  const slug = /^\/t\/([^/]+)\/\d+/.exec(url.pathname)?.[1];
  if (slug !== undefined) return humanized(slug);
  const segment = url.pathname.split("/").filter((part) => part !== "").at(-1);
  return segment === undefined ? undefined : humanized(segment);
}

/** The titles the turn's successful docs_search results give, by page key. */
function searchTitles(results: readonly ToolResult[]): Map<string, string> {
  const titles = new Map<string, string>();
  for (const entry of results) {
    if (entry.tool !== "docs_search" || entry.isError === true || toolFailure(entry.result, entry.tool) !== undefined) continue;
    for (const hits of Object.values(asRecord(entry.result))) {
      for (const hit of asArray(hits)) {
        const title = hit["title"], url = hit["url"];
        const key = typeof url === "string" ? canonicalSourceUrl(url) : undefined;
        if (key !== undefined && typeof title === "string" && !titles.has(key)) titles.set(key, title);
      }
    }
  }
  return titles;
}

/** The first label that survives sanitizeSourceLabel: the page's own title, the search hit's, the page text's, the URL's words, then the site. */
function sourceLabel(record: Record<string, unknown>, url: URL, searched: string | undefined): string {
  const fromText = record["communityContent"] === true || typeof record["text"] !== "string" ? undefined : pageTitle(record["text"]);
  for (const candidate of [record["title"], searched, fromText, urlWords(url)]) {
    const label = typeof candidate === "string" ? sanitizeSourceLabel(candidate) : "";
    if (label !== "") return label;
  }
  return url.hostname;
}

/**
 * The pages docs_read returned in this turn, in the order it read them, once
 * each: only a result with page text, no failure, an allowed URL (ADR 0037)
 * and at most maxEngineSourceUrlBytes. A source carries no page text.
 */
export function docsSourcesFromResults(results: readonly ToolResult[], linkHosts: ReadonlySet<string>): Source[] {
  const titles = searchTitles(results);
  const seen = new Set<string>();
  const sources: Source[] = [];
  for (const entry of results) {
    if (entry.tool !== "docs_read" || entry.isError === true || toolFailure(entry.result, entry.tool) !== undefined) continue;
    const record = asRecord(entry.result);
    const url = record["url"];
    if (typeof url !== "string" || typeof record["text"] !== "string" || !allowedLink(url, linkHosts) || Buffer.byteLength(url, "utf8") > maxEngineSourceUrlBytes) continue;
    const key = canonicalSourceUrl(url);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    sources.push({ text: "", label: sourceLabel(record, new URL(url), titles.get(key)), url });
  }
  return sources;
}

/** Only a successful, model-visible page of notes at the URL the tag reader matched to its request. */
export function releaseSourcesFromResults(results: readonly ToolResult[], linkHosts: ReadonlySet<string>): Source[] {
  const sources: Source[] = [];
  for (const entry of results) {
    if (entry.tool !== "github_search_releases" || entry.isError === true || toolFailure(entry.result, entry.tool) !== undefined) continue;
    const record = asRecord(entry.result);
    const url = record["url"], tag = record["tag"], body = record["body"];
    if (typeof record["offset"] !== "number" || typeof body !== "string" || body.trim() === "") continue;
    if (typeof url !== "string" || typeof tag !== "string" || tag === "") continue;
    if (Buffer.byteLength(url) > maxEngineSourceUrlBytes || !allowedLink(url, linkHosts)) continue;
    const label = sanitizeSourceLabel(`Release ${tag}`);
    if (label === "" || currentMatcher().has(Buffer.from(JSON.stringify([url, tag, label])))) continue;
    sources.push({ text: "", label, url });
  }
  return sources;
}

/**
 * The model's sources whole and in its order, then each of the run's own that
 * none of them already links to, until there are maxEngineSourcesTotal.
 * `added` is what came from the run: the end of `sources`.
 */
export function mergeSources(input: { modelSources: readonly Source[]; engineSources: readonly Source[]; linkHosts: ReadonlySet<string> }): { sources: Source[]; added: Source[] } {
  const seen = new Set<string>();
  for (const source of input.modelSources) {
    for (const url of modelSourceUrls(source, input.linkHosts)) {
      const key = canonicalSourceUrl(url);
      if (key !== undefined) seen.add(key);
    }
  }
  const sources = [...input.modelSources];
  const added: Source[] = [];
  for (const source of input.engineSources) {
    if (sources.length >= maxEngineSourcesTotal) break;
    const key = source.url === undefined ? undefined : canonicalSourceUrl(source.url);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    sources.push(source);
    added.push(source);
  }
  return { sources, added };
}

/** No image Markdown anywhere, so nothing can load a remote image. */
const noImages = (text: string): string => text.replace(/!+\[/g, "[");

/**
 * One source as a line of text, with its link only when it is on one of the team's hosts. A " - " keeps the link's
 * title apart from the source's other words, so the two never read as one run of text; the strip that joins several
 * sources uses " · " (service/token-agent/blocks.ts), and layout.ts reads either back as a separator.
 */
export function sourceLine(source: Source, linkHosts: ReadonlySet<string>): string {
  const link = source.url !== undefined && source.label !== undefined && allowedLink(source.url, linkHosts) ? `[${source.label}](${source.url})` : source.label;
  return noImages(linkSafe(noImages([link, source.text].filter((part) => part !== undefined && part !== "").join(" - ")), linkHosts));
}

/** The text with these lines put right after line `after`. */
export function insertLines(text: string, after: number, added: readonly string[]): string {
  const lines = text.split("\n");
  return [...lines.slice(0, after + 1), ...added, ...lines.slice(after + 1)].join("\n");
}

/**
 * When the text keeps a "Sources" heading with no list after it, the text
 * with each source that paragraph does not already link to as a bullet right
 * after it, never under a second heading; undefined when it keeps none.
 */
export function appendMissingSourcesToRetained(text: string, sources: readonly Source[], linkHosts: ReadonlySet<string>): string | undefined {
  const section = retainedSourcesSection(text);
  if (section === undefined) return undefined;
  const paragraph = text.split("\n").slice(section.headingLine, section.endLine + 1).join("\n");
  const keys = (urls: readonly string[]): string[] => urls.map(canonicalSourceUrl).filter((key) => key !== undefined);
  const cited = new Set(keys(modelSourceUrls({ text: paragraph }, linkHosts)));
  const missing = sources.filter((source) => {
    const own = keys(modelSourceUrls(source, linkHosts));
    return own.length === 0 || !own.some((key) => cited.has(key));
  });
  return missing.length === 0 ? text : insertLines(text, section.endLine, missing.map((source) => `- ${sourceLine(source, linkHosts)}`));
}
