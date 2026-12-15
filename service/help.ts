import type { Team } from "./team.ts";
import type { ToolName } from "./tools/catalogue.ts";

// The team's help note template, filled in by about_me (service/tools/self.ts)
// when a team has no token-agent override. A team writes its own in
// teams/<team>/help.md; a team without one gets the core note below. It is in
// the persona's voice (service/persona.ts) and takes these placeholders:
//
//   {{displayName}}    the persona's display name, such as AI Assistant
//   {{command}}        the slash command, without the slash
//   {{example}}        the command's example question
//   {{reads}}          a list of what the team's tools read, one line each
//   {{retentionDays}}  the days the service keeps a thread's memory after its last question (ADR 0036)

export const coreHelp = `I'm {{displayName}}, an AI assistant, not a person. I'm quick, but I can be wrong, so check what I say before you rely on it.

Ask me with \`/{{command}} <alias> <question>\`, for example \`/{{command}} <alias> {{example}}\`. You can also mention me with your question in an allowed room, at the top or in any thread there. I usually answer in that thread or start one under your message. In a room I answer only a mention of me or \`/{{command}}\`, so to follow up in my thread, mention me or use \`/{{command}}\` there. In a direct message with me, a plain message is enough. Allowed users can run \`/{{command}} <alias> status\` where they can ask me for a private status check; my owner or a workspace administrator can run it from any channel, private group, or direct message, including when I am offline.

My built-in sources are read-only, and I can't change any of them:
{{reads}}

If you connect a personal account, I use it only for your questions in a direct message with you. Send me "my connections" there to see your sign-ins and disconnect one for all agents. Check the whole answer before you choose Share in this room.

Optional working files, sandboxed commands, a browser for offline file screenshots and, on supported hosts, interactive sessions (reading pages, clicking, typing and choosing), or acting connectors are off unless an administrator turns them on for an agent, and some of their actions wait for approval on a card. Sandboxed commands and browser sessions stay offline unless this server and an administrator allow internet access; local file screenshots always stay offline.

I remember a thread until nobody has asked me anything there for {{retentionDays}} days. Then I delete my copy; the thread stays in Rocket.Chat.

Rate an answer with the thumbs up or thumbs down under it. Your vote stays with the team that runs me, and a thumbs down is how answers get better.`;

/**
 * What each tool reads, as the source and the kinds of record; tools with the
 * same source share one line.
 */
const reads: Record<ToolName, { source: string; what: string[] }> = {
  github_search_issues: { source: "GitHub", what: ["issues", "pull requests"] },
  github_read_issue: { source: "GitHub", what: ["issues", "pull requests"] },
  github_search_releases: { source: "GitHub", what: ["releases"] },
  github_latest_releases: { source: "GitHub", what: ["releases"] },
  github_search_code: { source: "GitHub", what: ["code"] },
  github_read_file: { source: "GitHub", what: ["code"] },
  github_compare: { source: "GitHub", what: ["code"] },
  github_list_dir: { source: "GitHub", what: ["code"] },
  docs_search: { source: "public Rocket.Chat", what: ["docs, developer docs, handbook and forums (Rocket.Chat documentation only; your own docs need a connector)"] },
  docs_read: { source: "public Rocket.Chat", what: ["docs, developer docs, handbook and forums (Rocket.Chat documentation only; your own docs need a connector)"] },
  weather_get: { source: "MET Norway", what: ["public weather forecasts"] },
  web_search: { source: "public web search", what: ["search result titles, URLs and short descriptions"] },
  rocketchat_thread_read: { source: "Rocket.Chat", what: ["threads in the room you ask in"] },
  rocketchat_room_read: { source: "Rocket.Chat", what: ["allowed rooms"] },
  rocketchat_room_search: { source: "Rocket.Chat", what: ["allowed rooms"] },
  rocketchat_attachment_read: { source: "Rocket.Chat", what: ["files and images posted in threads"] },
  jira_search: { source: "Jira", what: ["issues"] },
  jira_read_issue: { source: "Jira", what: ["issues", "their comments"] },
};

const and = (items: string[]): string => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`;

/** One bullet per source the team's tools read, such as "- GitHub issues, releases and code". */
function readsList(tools: readonly ToolName[], images = false): string {
  const sources = new Map<string, string[]>();
  for (const tool of tools) {
    const { source, what } = tool === "rocketchat_attachment_read" && !images
      ? { source: "Rocket.Chat", what: ["files posted in threads"] }
      : reads[tool];
    const kinds = sources.get(source) ?? [];
    for (const kind of what) if (!kinds.includes(kind)) kinds.push(kind);
    sources.set(source, kinds);
  }
  return [...sources].map(([source, kinds]) => `- ${source} ${and(kinds)}`).join("\n");
}

function staticValues(team: Pick<Team, "tools" | "persona" | "app"> & { images?: boolean }, retentionDays: number): Record<string, string> {
  return {
    displayName: team.persona.displayName,
    command: team.app.command,
    example: team.app.commandExample,
    reads: `This list describes approved capabilities; an administrator may turn them off.\n${readsList(team.tools, team.images === true)}`,
    retentionDays: String(retentionDays),
  };
}

function replacePlaceholders(text: string, file: string, values: Record<string, string>): string {
  return text.replace(/\{\{([^}]*)\}\}/g, (_, name: string) => {
    // Own keys only: {{constructor}} must fail too, not print a function.
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    if (value === undefined) throw new Error(`teams/<team>/${file} has a placeholder the core does not fill; service/help.ts lists them`);
    return value;
  });
}

/** The team's help note with every placeholder filled. Throws on a placeholder it does not know, so a typo never ships. */
export function helpNote(team: Pick<Team, "help" | "tools" | "persona" | "app"> & { images?: boolean }, retentionDays: number): string {
  return replacePlaceholders(team.help.trim(), "help.md", staticValues(team, retentionDays));
}
