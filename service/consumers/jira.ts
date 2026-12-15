import type { JiraSettings } from "../config.ts";
import { credentialed, identities } from "../ledger.ts";
import { reveal } from "../secrets/reveal.ts";
import { getJson, type Fetch } from "../tools/http.ts";

// The held connection probe also calls this until the status-probe join.
export function jiraAuthorization(settings: Pick<JiraSettings, "email" | "apiToken">): string {
  return "Basic " + Buffer.from(settings.email + ":" + reveal(settings.apiToken)).toString("base64");
}
export function probeJiraMyself(settings: Pick<JiraSettings, "apiUrl" | "email" | "apiToken">, transport: Fetch, signal: AbortSignal): Promise<Response> {
  return transport(`${settings.apiUrl}/rest/api/3/myself`, {
    headers: { accept: "application/json", "user-agent": "agent-core", authorization: jiraAuthorization(settings) },
    redirect: "error",
    signal,
  });
}

export function jiraReader(settings: JiraSettings, transport: Fetch) {
  const send = credentialed(identities.jira, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", jiraAuthorization(settings));
    return transport(input, { ...init, headers });
  });
  return (path: string, query: Record<string, string>) =>
    getJson(send, "Jira", settings.apiUrl + "/rest/api/3" + path + "?" + new URLSearchParams(query).toString(), { "user-agent": "agent-core" });
}
