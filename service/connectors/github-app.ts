import { githubMcp } from "../admin-client/connector-catalogue.ts";
import type { PersonalSignIn } from "./registry.ts";

export const githubIssuer = "https://github.com/login/oauth";
export const githubPullReads = `${githubMcp}x/pull_requests/readonly`;

/** Only this complete registration permits a GitHub App exchange and the extra account read (ADR 0072). */
export function githubApp(p: PersonalSignIn, resource: string): boolean {
  return p.provider === "github-app" && (resource === githubMcp || resource === githubPullReads) && p.issuer === githubIssuer && p.issParameter &&
    p.authorizationEndpoint === "https://github.com/login/oauth/authorize" &&
    p.tokenEndpoint === "https://github.com/login/oauth/access_token" && p.revocationEndpoint === undefined &&
    p.tokenAuth === "client_secret_post" && p.clientSecretRef !== undefined && p.emailMatch === "required" && p.scopes.length === 0;
}
