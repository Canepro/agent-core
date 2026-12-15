import { WORKSPACE_TOOLS } from "@mastra/core/workspace";

// The workspace tools by name (ADR 0070, ADR 0071), in a module of their own that imports no other workspace module,
// so the hooks, the output processor (visible.ts) and the footer read them without an import cycle.

const F = WORKSPACE_TOOLS.FILESYSTEM;
/** The eight file tools an agent's workspace lists (file-hooks.ts). */
export const fileTools: readonly string[] = [F.READ_FILE, F.WRITE_FILE, F.EDIT_FILE, F.LIST_FILES, F.DELETE, F.FILE_STAT, F.MKDIR, F.GREP];

/** The footer's short names for the workspace tools (token-agent/main.ts); every tool here has its results scrubbed (visible.ts). */
export const workspaceNames: Readonly<Record<string, string>> = {
  ...Object.fromEntries(fileTools.map((tool) => [tool, "Files"])), [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]: "Command", workspace_pull_attachment: "Thread files",
  workspace_post_file: "Posted file", workspace_withdraw_room_approval: "Room files", workspace_withdraw_command_approval: "Commands",
  browser_open: "Browser", browser_goto: "Browser", browser_snapshot: "Browser", browser_close: "Browser",
  browser_click: "Browser", browser_type: "Browser", browser_select: "Browser", browser_screenshot: "Screenshot",
  browser_screenshot_file: "Screenshot", workspace_withdraw_browser_approval: "Browser",
};
