// The relay's slash command, without its slash, and its fixed shortcut
// commands. tools/token-app/package.ts writes this module again when it
// packages the app under another name, such as agent-token beside an Agents
// app that owns /agent, or with shortcuts such as /qa and /support: each
// shortcut forwards its whole text to the agent routed under its own name.

export const command = "agent";
export const appVersion: string | undefined = undefined;
export const shortcuts: readonly string[] = [];
