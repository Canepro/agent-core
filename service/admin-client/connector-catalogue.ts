// Provider setup suggestions shared by the operator, relay and CLI. A listing is neither an account nor a grant.
// Only the operator's add command can turn a suggestion into a connection (docs/connectors.md).
export interface ConnectorChoice {
  readonly id: string;
  readonly title: string;
  readonly group: string;
  readonly example: string;
  readonly setup: string;
  readonly docs: string;
  /** Absent when the provider creates a private server address for each installation. */
  readonly endpoint?: string;
}

const atlassian = "https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server/";
const zoho = "https://www.zoho.com/agents/resources/help/platform-reference/mcp-servers.html";
const workspace = "https://developers.google.com/workspace/guides/configure-mcp-servers/";
export const githubMcp = "https://api.githubcopilot.com/mcp/";

export const connectorCatalogue: readonly ConnectorChoice[] = [
  { id: "jira", title: "Jira", group: "Projects",
    example: "Find open work for a project and read an issue.",
    setup: "Choose Jira tools on the Atlassian server. Use a scoped service account or check personal OAuth support. One connection can also serve Confluence.",
    docs: atlassian, endpoint: "https://mcp.atlassian.com/v2/mcp" },
  { id: "github", title: "GitHub", group: "Development",
    example: "Read a pull request and check its open issues.",
    setup: "Use a GitHub App with read access to Email addresses for personal sign-in, or a limited shared token. Restrict repository access and review read tools first.",
    docs: "https://github.com/github/github-mcp-server", endpoint: githubMcp },
  { id: "zoho-desk", title: "Zoho Desk", group: "Support",
    example: "Look up a ticket and summarize its latest public reply.",
    setup: "Select Desk reads on your Zoho MCP server. Keep its address private. You also need OAuth. Shared access needs two files and manual token renewal.",
    docs: zoho },
  { id: "zoho-crm", title: "Zoho CRM", group: "Sales",
    example: "Look up an account and find its open deals.",
    setup: "Select CRM reads on your Zoho MCP server. Keep its address private. You also need OAuth. Shared access needs two files and manual token renewal.",
    docs: zoho },
  { id: "confluence", title: "Confluence", group: "Knowledge",
    example: "Find a runbook and read the steps for a release.",
    setup: "Reuse your Atlassian connection if it includes Confluence. Declare both kinds and review the page search and read tools.",
    docs: atlassian, endpoint: "https://mcp.atlassian.com/v2/mcp" },
  { id: "google-drive", title: "Google Drive", group: "Files",
    example: "Find a document by name and check when it changed.",
    setup: "Enable the Drive MCP service and API for the Google Cloud project. Check OAuth consent and file access for the intended account.",
    docs: workspace, endpoint: "https://drivemcp.googleapis.com/mcp/v1" },
  { id: "google-docs", title: "Google Docs", group: "Knowledge",
    example: "Read a project brief and summarize its milestones.",
    setup: "Enable the Docs service and API in Google Cloud. Check OAuth access to the document and review read tools.",
    docs: workspace, endpoint: "https://docsmcp.googleapis.com/mcp/v1" },
  { id: "google-sheets", title: "Google Sheets", group: "Data",
    example: "Read a range of cells and compare weekly totals.",
    setup: "Enable the Sheets service and API in Google Cloud. Check OAuth consent and allow the required spreadsheet reads.",
    docs: workspace, endpoint: "https://sheetsmcp.googleapis.com/mcp/v1" },
  { id: "gmail", title: "Gmail", group: "Communication",
    example: "Find recent mail about an upcoming meeting.",
    setup: "Enable Gmail MCP in Google Cloud. Check Workspace approval and personal OAuth support before connecting a mailbox.",
    docs: workspace, endpoint: "https://gmailmcp.googleapis.com/mcp/v1" },
  { id: "google-calendar", title: "Google Calendar", group: "Communication",
    example: "Check which meetings are coming up tomorrow.",
    setup: "Enable the Calendar service and API. Check personal OAuth support and choose the calendar read tools.",
    docs: workspace, endpoint: "https://calendarmcp.googleapis.com/mcp/v1" },
  { id: "slack", title: "Slack", group: "Communication",
    example: "Find an earlier decision in a channel.",
    setup: "Check Slack app eligibility and user scopes. Review search and channel history separately before enabling them.",
    docs: "https://docs.slack.dev/ai/slack-mcp-server/", endpoint: "https://mcp.slack.com/mcp" },
  { id: "notion", title: "Notion", group: "Knowledge",
    example: "Search a team wiki and read a matching page.",
    setup: "Check OAuth support for your Notion workspace and restrict page access to the intended audience.",
    docs: "https://developers.notion.com/guides/mcp/get-started-with-mcp", endpoint: "https://mcp.notion.com/mcp" },
  { id: "microsoft-learn", title: "Microsoft Learn", group: "Knowledge",
    example: "Look up the official instructions for an Azure service.",
    setup: "Use the public documentation server with --auth none. Review the documentation search and fetch tools.",
    docs: "https://learn.microsoft.com/en-us/training/support/mcp", endpoint: "https://learn.microsoft.com/api/mcp" },
  { id: "linear", title: "Linear", group: "Projects",
    example: "Check which issues are still open in the current cycle.",
    setup: "Choose read-only permissions in Linear. Check token or OAuth support for your workspace.",
    docs: "https://linear.app/docs/mcp", endpoint: "https://mcp.linear.app/mcp" },
  { id: "asana", title: "Asana", group: "Projects",
    example: "List unfinished tasks on a project.",
    setup: "Check Asana OAuth client access for the selected workspace. Use the version 2 server.",
    docs: "https://developers.asana.com/docs/using-asanas-mcp-server", endpoint: "https://mcp.asana.com/v2/mcp" },
  { id: "figma", title: "Figma", group: "Design",
    example: "Inspect a design frame and its key measurements.",
    setup: "Check your Figma plan, file permissions and OAuth access to the remote server.",
    docs: "https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/", endpoint: "https://mcp.figma.com/mcp" },
  { id: "gitlab", title: "GitLab.com", group: "Development",
    example: "Read a merge request and its discussion.",
    setup: "Enable the GitLab MCP server for the group and check client authorization. For a self-managed instance use a custom connector.",
    docs: "https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_server/", endpoint: "https://gitlab.com/api/v4/mcp" },
  { id: "sentry", title: "Sentry", group: "Operations",
    example: "Find the most frequent errors in a release.",
    setup: "Check Sentry OAuth access to the organization and select the issue and event reads you need.",
    docs: "https://docs.sentry.io/product/sentry-mcp/", endpoint: "https://mcp.sentry.dev/mcp" },
  { id: "grafana", title: "Grafana Cloud", group: "Operations",
    example: "Find a dashboard and inspect the related alerts.",
    setup: "Check OAuth access to your Grafana Cloud stack. Review query tools against the data sources that account can reach.",
    docs: "https://grafana.com/docs/grafana-cloud/ai-tools/mcp-servers/cloud-mcp/", endpoint: "https://mcp.grafana.com/mcp" },
  { id: "vercel", title: "Vercel", group: "Operations",
    example: "Find the latest deployment for a project.",
    setup: "Check Vercel team consent and OAuth support. Review deployment reads before assigning tools.",
    docs: "https://vercel.com/docs/mcp/vercel-mcp", endpoint: "https://mcp.vercel.com/" },
  { id: "cloudflare-docs", title: "Cloudflare Docs", group: "Knowledge",
    example: "Find a configuration example for Cloudflare Workers.",
    setup: "Use the public documentation server with --auth none and review the search tool.",
    docs: "https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/", endpoint: "https://docs.mcp.cloudflare.com/mcp" },
  { id: "hubspot", title: "HubSpot", group: "Sales",
    example: "Find a company and read its recent deals.",
    setup: "Create an MCP auth app in HubSpot. Check OAuth client support and select only the required CRM objects.",
    docs: "https://developers.hubspot.com/changelog/remote-hubspot-mcp-server-is-now-generally-available", endpoint: "https://mcp.hubspot.com/" },
  { id: "salesforce", title: "Salesforce", group: "Sales",
    example: "Find accounts and read their opportunity details.",
    setup: "Check the Salesforce hosted server requirements. This preset uses the production record read endpoint. Review object permissions first.",
    docs: "https://developer.salesforce.com/docs/platform/hosted-mcp-servers/guide/sobject-reads.html", endpoint: "https://api.salesforce.com/platform/mcp/v1/platform/sobject-reads" },
  { id: "stripe", title: "Stripe", group: "Payments",
    example: "Check a payment status in a test account.",
    setup: "Start with a Stripe sandbox and a restricted agent key for read access. Review payment tools before assigning them.",
    docs: "https://docs.stripe.com/mcp", endpoint: "https://mcp.stripe.com/" },
];

export function connectorChoice(id: string): ConnectorChoice | undefined {
  return connectorCatalogue.find((choice) => choice.id === id);
}

export interface ConnectorStatus {
  readonly id: string;
  readonly configured: number;
  readonly available: number;
}
export interface ConnectorDirectory {
  readonly state: "off" | "unavailable" | "on";
  readonly items: readonly ConnectorStatus[];
}

const fields = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

// Only display known ids. An older client can still show its own choices when the engine adds another one.
export function connectorDirectory(value: unknown): ConnectorDirectory | undefined {
  if (!fields(value)) return undefined;
  const { state, items } = value;
  if (state !== "on" && state !== "off" && state !== "unavailable") return undefined;
  if (!Array.isArray(items) || items.length > 512 || (state !== "on" && items.length !== 0)) return undefined;
  const seen = new Set<string>(), result: ConnectorStatus[] = [];
  for (const item of items as unknown[]) {
    if (!fields(item)) return undefined;
    const { id, configured, available } = item;
    if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,62}$/.test(id) || seen.has(id)) return undefined;
    if (!count(configured) || !count(available) || available > configured) return undefined;
    seen.add(id);
    if (connectorChoice(id)) result.push({ id, configured, available });
  }
  return { state, items: result };
}
