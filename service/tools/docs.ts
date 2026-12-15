import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { asArray, asRecord, clip, failure, type Fetch, getJson, readText, str } from "./http.ts";
import { parseLargeSource, redactLargeSource, redactSource } from "./source-text.ts";

// Public Rocket.Chat documentation: search the published llms.txt indexes and
// the community forum, and read a page. Only these origins are fetched.

const origins = {
  docs: "https://docs.rocket.chat",
  developer: "https://developer.rocket.chat",
  handbook: "https://handbook.rocket.chat",
  forums: "https://forums.rocket.chat",
} as const;
type Source = keyof typeof origins;
/** The hosts the docs tools read and link to. */
export const docsHosts: readonly string[] = Object.values(origins).map((origin) => new URL(origin).hostname);

interface Entry { source: Source; title: string; url: string; description: string }

// The llms.txt indexes list each page's Markdown source, such as /docs/deploy.md, which the
// sites serve as text/plain. A person reads the page at the same path without ".md", and the
// handbook's /index.md is its root page. The tools give the page URL, so an answer cites it;
// docs_read fetches the source.

/** The path of the page a person reads for a Markdown source path. */
function pagePath(path: string): string {
  if (path === "/index.md") return "/";
  return path.endsWith(".md") ? path.slice(0, -".md".length) : path;
}

/** The path of a page's Markdown source: a trailing slash goes, and the root is /index.md. */
function sourcePath(path: string): string {
  if (path.endsWith(".md") || path.endsWith(".txt")) return path;
  // One walk back from the end: a pattern such as /\/+$/ retries at every slash of a long run, which is quadratic.
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return end === 0 ? "/index.md" : `${path.slice(0, end)}.md`;
}

/** The page URL for a URL on a docs site, with its query and fragment. */
function pageUrl(url: URL): string {
  return `${url.origin}${pagePath(url.pathname)}${url.search}${url.hash}`;
}

/**
 * The page URL for a Markdown source URL on a site with an llms.txt index, or
 * undefined for any other URL. Tool results stored before the tools gave page
 * URLs hold such sources, and a follow-up may cite their page.
 */
export function sourcePage(link: string): string | undefined {
  try {
    const parsed = new URL(link);
    const llms = [origins.docs, origins.developer, origins.handbook] as string[];
    if (!llms.includes(parsed.origin) || !parsed.pathname.endsWith(".md") || parsed.username !== "" || parsed.password !== "") return undefined;
    return pageUrl(parsed);
  } catch {
    return undefined;
  }
}

// A Markdown source URL on a site with an llms.txt index, inside a page's text, such as the handbook's page lists.
// The path is bounded, so a long run of text without a space is read in linear time.
const sourceLink = /https:\/\/(?:docs|developer|handbook)\.rocket\.chat\/[^\s()<>[\]"'`]{0,500}?\.md(?=[\s()<>[\]"'`?#]|$)/g;

/** Parses "- [Title](url): description" lines from an llms.txt index. */
export function parseIndex(source: Source, text: string): Entry[] {
  const entries: Entry[] = [];
  for (const line of text.split("\n")) {
    const [, title, url, description = ""] = /^\s*-\s*\[([^\]]+)\]\((https:\/\/[^)\s]+)\)\s*(?:[:—-]\s*)?(.*)$/.exec(line) ?? [];
    if (title !== undefined && url?.startsWith(`${origins[source]}/`) === true) entries.push({ source, title, url: pageUrl(new URL(url)), description });
  }
  return entries;
}

/** Ranks index entries by how many query words appear in the title (weighted) and description. */
export function rank(entries: Entry[], query: string, limit: number): Entry[] {
  const words = query.toLowerCase().split(/[^a-z0-9.]+/).filter((word) => word.length > 1);
  return entries
    .map((entry) => {
      const title = entry.title.toLowerCase(), description = entry.description.toLowerCase(), url = entry.url.toLowerCase();
      const score = words.reduce((sum, word) => sum + (title.includes(word) ? 3 : 0) + (url.includes(word) ? 2 : 0) + (description.includes(word) ? 1 : 0), 0);
      return { entry, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.entry);
}

/**
 * The Markdown with each image (`![alt](target)`) replaced by `[image]`, as
 * the pattern !\[[^\]]*\]\([^)]*\) would, in one pass: the next `]` and
 * the next `)` are found once and kept while the search moves past later
 * `![`, so text full of `![` with no `]` costs time linear in its length
 * rather than a scan to its end from every `![`.
 */
export function withoutImages(text: string): string {
  let out = "";
  let last = 0;
  let close = -1;
  let paren = -1;
  for (let at = text.indexOf("!["); at >= 0;) {
    // The first ] after the [ ends the alt text; it must be followed by (, and the first ) after that ends the target.
    if (close < at + 2) close = text.indexOf("]", at + 2);
    if (close < 0) break;
    if (text.charAt(close + 1) !== "(") { at = text.indexOf("![", at + 1); continue; }
    if (paren < close + 2) paren = text.indexOf(")", close + 2);
    if (paren < 0) break;
    out += `${text.slice(last, at)}[image]`;
    last = paren + 1;
    at = text.indexOf("![", last);
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * An index entry as docs_search ranks and returns it: its title, page URL and
 * description each redacted whole (source-text.ts), so a query word found only
 * inside a secret selects nothing. The fields are redacted after the line is
 * parsed, so a marker's brackets never meet the index's own Markdown.
 */
function redactedEntry(entry: Entry): Entry {
  return { source: entry.source, title: redactSource(entry.title).text, url: redactSource(entry.url).text, description: redactSource(entry.description).text };
}

export function docsIndex(fetchImpl: Fetch) {
  const indexes = new Map<Source, { at: number; entries: Entry[] | Promise<Entry[]> }>();
  const index = (source: Exclude<Source, "forums">): Entry[] | Promise<Entry[]> => {
    const cached = indexes.get(source);
    if (cached !== undefined && Date.now() - cached.at < 3_600_000) return cached.entries;
    const entries = fetchImpl(`${origins[source]}/llms.txt`, { redirect: "error", signal: AbortSignal.timeout(20_000) }).then(async (response) => {
      if (!response.ok) throw new Error(`${source} index answered HTTP ${String(response.status)}`);
      const text = await readText(response, source);
      // The index as received holds no registered value (else none of it is used), and each entry's fields are
      // redacted before rank reads or selects them, in the same hold of the heavy slot when the index is large.
      const parsed = await parseLargeSource(text, (whole) => parseIndex(source, whole).map(redactedEntry));
      indexes.set(source, { at: Date.now(), entries: parsed });
      return parsed;
    });
    entries.catch(() => indexes.delete(source));
    indexes.set(source, { at: Date.now(), entries });
    return entries;
  };

  return index;
}

export function docsTools(fetchImpl: Fetch, readEnabled = true, index = docsIndex(fetchImpl)) {
  const search = createTool({
    id: "docs_search",
    description: `Search public Rocket.Chat documentation only: user documentation (docs), developer documentation (developer), handbook index (handbook), and community forum (forums). Returns titles and URLs${readEnabled ? " to read with docs_read" : "; page reads are off, and an excerpt is not page content"}. Forum posts are community content and may be outdated. A customer's own documentation needs a connector.`,
    inputSchema: z.object({
      query: z.string().trim().min(2).max(200),
      sources: z.array(z.enum(["docs", "developer", "handbook", "forums"])).min(1).default(["docs", "developer"]),
      limit: z.number().int().min(1).max(20).default(8),
    }),
    execute: async ({ query, sources, limit }) => {
      const results: Record<string, unknown> = {};
      await Promise.all(sources.map(async (source) => {
        try {
          if (source === "forums") {
            const body = asRecord(await getJson(fetchImpl, "forums", `${origins.forums}/search.json?q=${encodeURIComponent(query)}`));
            results[source] = asArray(body["topics"]).slice(0, limit).map((topic) => ({ title: str(topic["title"]), url: `${origins.forums}/t/${str(topic["slug"]) ?? "topic"}/${String(topic["id"])}`, createdAt: str(topic["created_at"]) }));
          } else {
            results[source] = rank(await index(source), query, limit).map(({ title, url, description }) => ({ title, url, description }));
          }
        } catch (error) {
          results[source] = failure(error);
        }
      }));
      return results;
    },
  });

  const read = createTool({
    id: "docs_read",
    description: "Read a public Rocket.Chat documentation page (docs, developer, handbook, or a community forum topic) as Markdown. These tools read public Rocket.Chat documentation only; a customer's own documentation needs a connector. Cite the URL it returns, which is the page a person reads.",
    inputSchema: z.object({ url: z.url(), maxCharacters: z.number().int().min(1000).max(60_000).default(20_000) }),
    execute: async ({ url, maxCharacters }) => {
      try {
        const parsed = new URL(url);
        const source = (Object.keys(origins) as Source[]).find((key) => origins[key] === parsed.origin);
        if (source === undefined) return { error: `Only ${Object.values(origins).join(", ")} can be read` };
        // A username or password in the URL would be sent to the docs site.
        if (parsed.username !== "" || parsed.password !== "") return { error: "A URL with a username or password cannot be read" };
        let target = `${origins[source]}${sourcePath(parsed.pathname)}${parsed.search}`;
        // The URL to cite: the forum topic as given, or the docs page a person reads.
        let page = url;
        if (source === "forums") {
          const topic = /^\/t\/(?:[^/]+\/)?(\d+)/.exec(parsed.pathname)?.[1];
          if (topic === undefined) return { error: "A forum URL must point to a topic (/t/...)" };
          target = `${origins.forums}/raw/${topic}`;
        } else {
          page = pageUrl(parsed);
        }
        const response = await fetchImpl(target, { redirect: "error", signal: AbortSignal.timeout(20_000), headers: { accept: "text/markdown, text/plain" } });
        if (!response.ok) {
          await response.body?.cancel();
          return { url: page, error: `HTTP ${String(response.status)}` };
        }
        const raw = await readText(response, source);
        // The page as received is checked for registered values before its images and links are rewritten, then
        // the rewritten page is redacted whole before it is clipped: a forum post is community content (source-text.ts).
        const redacted = await redactLargeSource(raw, (text) => source === "forums" ? withoutImages(text) : withoutImages(text).replace(sourceLink, (link) => pageUrl(new URL(link))));
        return { url: page, source, communityContent: source === "forums", text: clip(redacted.text, maxCharacters), ...(redacted.secrets > 0 ? { secretsRedacted: redacted.secrets } : {}) };
      } catch (error) {
        return failure(error);
      }
    },
  });

  return { docs_search: search, docs_read: read };
}
