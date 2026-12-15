import { credentialed, identities } from "../ledger.ts";
import { reveal } from "../secrets/reveal.ts";
import type { Secret } from "../secrets/types.ts";
import { type Fetch } from "../tools/http.ts";

/** Fixed production endpoint for Brave Search API web search. */
export const BRAVE_SEARCH_ORIGIN = "https://api.search.brave.com";
export const BRAVE_SEARCH_PATH = "/res/v1/web/search";
export const BRAVE_SEARCH_ENDPOINT = `${BRAVE_SEARCH_ORIGIN}${BRAVE_SEARCH_PATH}`;

/** Fixed production endpoint for Tavily Search API. */
export const TAVILY_SEARCH_ORIGIN = "https://api.tavily.com";
export const TAVILY_SEARCH_PATH = "/search";
export const TAVILY_SEARCH_ENDPOINT = `${TAVILY_SEARCH_ORIGIN}${TAVILY_SEARCH_PATH}`;

const defaultTimeoutMs = 15_000;

/**
 * Approved secret consumer for Brave Search API: sends a bodyless GET to the fixed Brave web search
 * endpoint (or a validated demo-only loopback rehearsal origin) with X-Subscription-Token attached
 * inside the credential boundary.
 */
export function braveSearchSender(
  credential: Secret | string,
  transport: Fetch,
  origin: string = BRAVE_SEARCH_ORIGIN,
): (params: URLSearchParams) => Promise<Response> {
  const send = credentialed(identities.webSearchBrave, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-subscription-token", reveal(credential));
    return transport(input, { ...init, headers });
  });
  return (params: URLSearchParams) => {
    const target = new URL(`${origin}${BRAVE_SEARCH_PATH}`);
    for (const [key, value] of params) target.searchParams.set(key, value);
    if (target.origin !== origin || target.pathname !== BRAVE_SEARCH_PATH) {
      throw new Error("web-search-endpoint-refused");
    }
    return send(target.toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(defaultTimeoutMs),
    });
  };
}

/**
 * Approved secret consumer for Tavily Search API: sends a JSON POST to the fixed Tavily search
 * endpoint (or a validated demo-only loopback rehearsal origin) with Authorization: Bearer attached
 * inside the credential boundary.
 */
export function tavilySearchSender(
  credential: Secret | string,
  transport: Fetch,
  origin: string = TAVILY_SEARCH_ORIGIN,
): (body: string) => Promise<Response> {
  const send = credentialed(identities.webSearchTavily, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", "Bearer " + reveal(credential));
    return transport(input, { ...init, headers });
  });
  return (body: string) => {
    const target = new URL(`${origin}${TAVILY_SEARCH_PATH}`);
    if (target.origin !== origin || target.pathname !== TAVILY_SEARCH_PATH) {
      throw new Error("web-search-endpoint-refused");
    }
    return send(target.toString(), {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(defaultTimeoutMs),
    });
  };
}
