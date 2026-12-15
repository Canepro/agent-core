import { credentialed, identities } from "../ledger.ts";
import { reveal } from "../secrets/reveal.ts";
import type { Secret } from "../secrets/types.ts";
import type { GitHubMode } from "../tools/catalogue.ts";
import { getJson, type Fetch } from "../tools/http.ts";

export function hasGitHubToken(github: { readonly mode?: GitHubMode | undefined; readonly token?: string | undefined; readonly credential?: Secret | undefined }): boolean {
  if (github.mode === "public") return false;
  return github.credential !== undefined || github.token !== undefined;
}

export function probeGitHubRateLimit(
  github: { readonly mode?: GitHubMode | undefined; readonly token?: string | undefined; readonly credential?: Secret | undefined },
  transport: Fetch,
  signal: AbortSignal,
): Promise<Response> {
  const token = github.mode === "public" ? undefined : (github.credential ?? github.token);
  const headers = new Headers();
  headers.set("accept", "application/vnd.github+json");
  headers.set("user-agent", "agent-core");
  if (token !== undefined) {
    headers.set("authorization", "Bearer " + reveal(token));
  }
  return transport("https://api.github.com/rate_limit", { headers, redirect: "error", signal });
}

export function githubReader(token: string | Secret | undefined, transport: Fetch, mode: GitHubMode = "token") {
  if (mode === "public") token = undefined;
  const send = credentialed(token === undefined ? identities.githubAnonymous : identities.githubToken, (input, init) => {
    const headers = new Headers(init?.headers);
    if (token !== undefined) {
      headers.set("authorization", "Bearer " + reveal(token));
    }
    return transport(input, { ...init, headers });
  });
  return (path: string) => {
    if (!path.startsWith("/")) throw new Error("github-path-refused");
    return getJson(send, "GitHub", "https://api.github.com" + path, {
      accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "agent-core",
    });
  };
}
