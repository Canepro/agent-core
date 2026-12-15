import { fill, type Lines, shownName, statusEmoji } from "./persona.ts";

// What an answer shows while it works (run.ts): the fixed activity line for
// each tool call, and the paced reporter that sends the newest status line.
// What the model names is model output: a tool or skill reaches the room only
// by a name the agent has, and anything else is "unknown".

export const unknownToolName = "unknown";

const activities: Record<string, string> = {
  skill_search: "Looking for the right skill…",
  skill_read: "Reading a skill reference…",
  rocketchat_thread_read: "Reading the thread…",
  rocketchat_room_read: "Reading a listed room…",
  rocketchat_room_search: "Searching a listed room…",
  rocketchat_attachment_read: "Reading a file from the thread…",
  github_search_issues: "Searching GitHub…",
  github_read_issue: "Reading the GitHub issue…",
  github_search_releases: "Searching GitHub releases…",
  github_latest_releases: "Listing the latest releases…",
  github_search_code: "Searching the source code…",
  github_read_file: "Reading a source file…",
  github_compare: "Comparing two releases…",
  github_list_dir: "Listing a source folder…",
  docs_search: "Searching the docs…",
  docs_read: "Reading the docs…",
  mastra_workspace_read_file: "Reading a file…",
  mastra_workspace_write_file: "Saving a file…",
  mastra_workspace_edit_file: "Editing a file…",
  mastra_workspace_list_files: "Listing files…",
  mastra_workspace_delete: "Deleting a file…",
  mastra_workspace_file_stat: "Checking a file…",
  mastra_workspace_mkdir: "Making a folder…",
  mastra_workspace_grep: "Searching the files…",
  workspace_pull_attachment: "Copying a file from the thread…",
  workspace_post_file: "Posting a file…",
  browser_screenshot_file: "Taking a screenshot…",
  workspace_withdraw_room_approval: "Asking before saving again…",
  mastra_workspace_execute_command: "Running a command\u2026",
  workspace_withdraw_command_approval: "Asking before running commands again\u2026",
};

/** What the placeholder says a tool call does; a skill by its footer name, such as "Reading the docs skill…". */
export function activity(tool: string, skill: string | undefined, lines: Lines, names: Readonly<Record<string, string>>): string {
  if (tool === "skill") return skill === undefined || skill === unknownToolName ? lines.readingASkill : fill(lines.readingSkill, { skill: shownName(skill, names) });
  if (tool === unknownToolName) return lines.runningATool;
  const known = activities[tool];
  if (known !== undefined) return known;
  const label = tool.startsWith("connection_") ? shownName(tool, names) : tool.replaceAll("_", " ");
  return `Running ${label}…`;
}

/** The status line for a tool call: the skill tools read a skill, every other tool looks something up. */
export function activityLine(tool: string, text: string): string {
  return `${tool.startsWith("skill") ? statusEmoji.readingSkill : statusEmoji.callingTool} ${text}`;
}

export const thinking = (text: string): string => `${statusEmoji.thinking} ${text}`;

/**
 * Edits the placeholder with what the agent is doing now. A new status is
 * sent as soon as the last edit has finished and flushMs has passed, so a
 * short tool call still shows, and a slow app never holds up the run.
 */
export function progressReporter(send: (status: string) => Promise<unknown>, flushMs: number) {
  let shown: string | undefined;
  let wanted: string | undefined;
  let lastAt = 0;
  let inFlight: Promise<unknown> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const flush = (): void => {
    if (stopped || inFlight !== undefined || timer !== undefined || wanted === undefined || wanted === shown) return;
    const wait = lastAt + flushMs - Date.now();
    if (wait > 0) {
      timer = setTimeout(() => { timer = undefined; flush(); }, wait);
      return;
    }
    const status = wanted;
    // A progress edit is advisory. Its owner reconciles an ambiguous write
    // independently of model completion and the terminal delivery.
    inFlight = send(status).catch(() => undefined).finally(() => { shown = status; lastAt = Date.now(); inFlight = undefined; flush(); });
  };
  return {
    set(status: string): void { wanted = status; flush(); },
    // The final reply does not wait for an edit still in flight, which could take its whole reply timeout: the app
    // takes one update of a reply at a time and ignores any that comes after the final one.
    stop() { stopped = true; clearTimeout(timer); return inFlight; },
  };
}
