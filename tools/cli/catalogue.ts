// CLI help and dispatch share this catalogue (ADR 0033).
import { agentEditFlags, agentFlags } from "../../service/admin-client/agent-fields.ts";
import { modelEntries, modelValued } from "./models.ts";
import { type Answer, type Planned, Problem, type State, Usage } from "./output.ts";
import { driverFor, imageOnly, inImage } from "./targets.ts";

export interface Entry {
  interactive?: boolean; replay?: boolean;
  path: string; example: string; args: string; question: string;
  effect: "read" | "build" | "change";
  /** Acts on a deployment, chosen by --target or the default; "optional" only with --target; false takes no target. */
  target: boolean | "optional";
  /** "image" is the CLI inside the released image, acting on the service beside it. */
  drivers: string[]; flags: string[];
  states: Partial<Record<State, string>>; exits: number[];
}

export const groups: Record<string, string> = {
  status: "Is the service up, and which token agents are listening?",
  usage: "Model tokens, estimated cost and the monthly budget",
  skills: "List, add and remove skills or update the deployment source",
  app: "The token relay app: installed version, package and install",
  receipt: "Which skills and tools a question was allowed to use",
  ledger: "Who read a record through the bot, and what a person's questions read",
  agents: "The engine's agents through its admin API: list, view, show, create, change and remove",
  connector: "List connector setup options and preview data zones for running agents",
  models: "Model providers and selections through the admin API: providers, list and pick",
  self: "This CLI: version, update, and the targets it knows",
};

const workspace = ["workspace"], image = ["image"], remote = ["remote"], none: string[] = [];
const refused = "The engine refused with its fixed code, or a flag or file is not valid; nothing written", silent = "The engine's admin API did not answer, or answered 5xx";
const owned = `${refused}; a file or page agent is its owner's (agent-owned-by-file, agent-owned-by-page)`, unreachable = "Target unreachable";
const flagOf = (flag: string) => flag === "approved-sites" ? "approved-sites-file" : flag;
const change = (states: Partial<Record<State, string>>, exits: number[]) => ({ effect: "change" as const, states, exits: [0, 1, ...exits, 64] });

const agentsList: Entry = { path: "agents list", example: "agent-core agents list --target lab", args: "", question: "Which agents does the engine run, who owns each, and is any held?", effect: "read", target: true, drivers: remote, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Agents listed, none held", ATTENTION: "An agent is held, or there is none", BLOCKED: "The engine refused, with its fixed code", ERROR: silent } };
export const catalogue: Entry[] = [
  { path: "usage", example: "agent-core usage", args: "", question: "What did this bot use today, over seven days and this month?", effect: "read", target: true, drivers: image, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Usage read", ATTENTION: "Budget threshold reached or usage incomplete", BLOCKED: "Usage unreadable", ERROR: unreachable } },
  { path: "status", example: "agent-core status", args: "", question: "Is the service up, and which token agents are listening?", effect: "read", target: true, drivers: image, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Service up with every connection ok, or every token agent listening", ATTENTION: "A connection not ok, the skills behind, no agent yet, or a token agent down or its token not ok", BLOCKED: "Service down, waiting for ownership of its database, or no token agent listening", ERROR: unreachable } },
  { path: "status doctor", example: "agent-core status doctor", args: "", question: "Can this service run commands in a box, and how well isolated are they?", effect: "read", target: true, drivers: image, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "The sandbox runner is ready", ATTENTION: "Commands in a box are not set up here, or the runner says ready but reports a check that is not ok", BLOCKED: "The runner answered that it is not ready, with its fixed reason", ERROR: "The runner did not answer, or its answer was not signed" } },
  { path: "skills show", example: "agent-core skills show", args: "", question: "Which skills commit is pinned, and which is deployed?", effect: "read", target: true, drivers: image, flags: [], exits: [0, 1, 3, 64],
    states: { OK: "Same commit", ATTENTION: "Deployed commit differs from the pin", ERROR: "Pin or /healthz unreadable" } },
  { path: "skills fetch", example: "agent-core skills fetch ./skills --pin pin.json", args: "[<out>] [<source>]", question: "Copy the pinned skills into a skills source folder", effect: "build", target: false, drivers: none, flags: ["team", "pin"], exits: [0, 2, 3, 64],
    states: { OK: "Skills copied at the pinned commit", BLOCKED: "Commit or a skill missing, or a symlink", ERROR: "Skills source unreadable, with git's exit code" } },
  { path: "skills list", example: "agent-core skills list --target lab", args: "", question: "Which skills can each agent use at the loaded version?", effect: "read", target: true, drivers: remote, flags: [], exits: [0, 2, 3, 64],
    states: { OK: "Skills listed per agent", BLOCKED: refused, ERROR: silent } },
  { path: "skills add", example: "agent-core skills add ./guide --target lab", replay: false, args: "<folder>", question: "Add a skill from a folder containing SKILL.md", target: true, drivers: remote, flags: [], ...change(
    { OK: "Checked or added the skill", BLOCKED: refused, ERROR: silent }, [2, 3]) },
  { path: "skills remove", example: "agent-core skills remove guide --target lab", replay: false, args: "<name>", question: "Remove an added skill and its agent assignments", target: true, drivers: remote, flags: [], ...change(
    { OK: "Checked or removed the skill", BLOCKED: refused, ERROR: silent }, [2, 3]) },
  { path: "skills update", example: "agent-core skills update 0123456789abcdef0123456789abcdef01234567 --target lab --pin pin.json", args: "<version> [<source>]", question: "Move the mounted skills to a Git commit with --compose, or plan an image-based release with --pin", target: true, drivers: remote, flags: ["compose", "pin"], ...change(
    { OK: "Plan or verified version", BLOCKED: "Version, source or engine refused", ERROR: "Engine or skills source unavailable" }, [2, 3]) },
  { path: "app show", example: "agent-core app show --target demo", args: "", question: "Which relay app version is installed, and is it configured?", effect: "read", target: true, drivers: workspace, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Enabled at the packaged version, every setting set", ATTENTION: "Older version, or routing unset, empty, or invalid", BLOCKED: "Not installed, disabled, or the engine URL or relay secret unset", ERROR: "No right to read apps, or the workspace unreachable" } },
  { path: "app package", example: "agent-core app package relay.zip", args: "[<out>]", question: "Build the relay app zip", effect: "build", target: false, drivers: none, flags: ["command", "shortcuts"], exits: [0, 2, 64],
    states: { OK: "Zip written, with SHA-256", BLOCKED: "Command or shortcut name invalid, or run from the release file" } },
  { path: "app install", example: "agent-core app install --target demo --zip relay.zip --sha256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", args: "", question: "Install or upgrade the relay app from an exact zip with a token", target: true, drivers: workspace, flags: ["zip", "sha256"], ...change(
    { OK: "Installed and enabled", BLOCKED: "No zip or checksum given, checksum or app id mismatch, or the token lacks the right to manage apps", ERROR: "Workspace refused a call" }, [2, 3]) },
  { path: "receipt", example: "agent-core receipt reply-42", args: "<reply-id>", question: "Which capabilities did this question run with, and why?", effect: "read", target: true, drivers: image, flags: [], exits: [0, 1, 2, 3, 64], states: { OK: "Receipt found", ATTENTION: "No retained receipt", BLOCKED: "Receipts unreadable", ERROR: unreachable } },
  { path: "ledger", example: "agent-core ledger --user demo --limit 10", args: "", question: "Who read this record through the bot, or what did this person's questions read, and when?", effect: "read", target: true, drivers: image, flags: ["record", "user", "from", "to", "limit"], exits: [0, 1, 2, 3, 64],
    states: { OK: "Rows found, newest first", ATTENTION: "No row matches, or more rows match than --limit shows", BLOCKED: "The service's database or its access ledger is unreadable from here", ERROR: unreachable } },
  agentsList,
  { path: "agents view", example: "agent-core agents view --target lab", args: "", question: "Browse agents and preview, confirm or cancel changes in a terminal", effect: "read", target: true, interactive: true, drivers: agentsList.drivers, flags: [], exits: [0, 2, 3, 64, 129, 130, 131, 143, 146, 148],
    states: { OK: "View closed", BLOCKED: "Driver cannot list agents", ERROR: "View stopped unexpectedly" } },
  { path: "agents show", example: "agent-core agents show helper --target lab", args: "<id>", question: "What does this agent run with: owner, bot user, token state, model, tools and skills?", effect: "read", target: true, drivers: remote, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Found, not held, token set", ATTENTION: "Held, or its token missing or unreadable", BLOCKED: "The engine refused or has no such agent, with its fixed code", ERROR: silent } },
  { path: "agents create", example: "agent-core agents create helper --target lab --file helper.json --host-ref", replay: false, args: "<id>", question: "Create an admin agent from its fields, skills and token", target: true, drivers: remote, flags: ["file", ...agentFlags.map(flagOf), "bot-token-file", "host-ref"], ...change(
    { OK: "Created, with its revision and audit id", BLOCKED: refused, ERROR: silent }, [2, 3]) },
  { path: "agents set", example: "agent-core agents set helper --target lab --skills search", replay: false, args: "<id>", question: "Change an admin agent's fields, skills or token", target: true, drivers: remote, flags: ["file", ...agentEditFlags.map(flagOf), "add-skill", "remove-skill", "added-skills", "bot-token-file", "host-ref"], ...change(
    { OK: "Changed, with its revision and audit id", BLOCKED: owned, ERROR: silent }, [2, 3]) },
  { path: "agents remove", example: "agent-core agents remove helper --target lab", replay: false, args: "<id>", question: "Remove an admin agent; its id is never used again", target: true, drivers: remote, flags: [], ...change(
    { OK: "Removed; its token is ended once Rocket.Chat says it is dead", BLOCKED: owned, ERROR: silent }, [2, 3]) },
  { path: "connector preview", example: "agent-core connector preview --zone catalog-docs --connectors catalog --target lab", args: "", question: "Which running agents would this data zone newly block?", effect: "read", target: true, drivers: remote, flags: ["zone", "connectors", "groups", "public", "memory", "sandbox", "rooms"], exits: [0, 1, 2, 3, 64],
    states: { OK: "No new refusals", ATTENTION: "Running agents would be refused", BLOCKED: "Invalid zone or target refused", ERROR: "Live preview unavailable" } },
  { path: "connector list", example: "agent-core connector list", args: "[<id>]", question: "Which connectors can be set up, how to add one, and how many are ready on a target?", effect: "read", target: "optional", drivers: remote, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Options listed, with counts when a remote target answered on", ATTENTION: "Connectors off or status unavailable on the target", BLOCKED: "Unknown connector option, or target refused", ERROR: silent } },
  ...modelEntries,
  { path: "self version", example: "agent-core self version", args: "", question: "Which version is this, and which is the latest?", effect: "read", target: false, drivers: none, flags: [], exits: [0, 1, 64],
    states: { OK: "Running the latest release", ATTENTION: "A newer release exists, or the latest is unreadable" } },
  { path: "self update", example: "agent-core self update", args: "", question: "Replace this file with the latest release", target: false, drivers: none, flags: [], ...change(
    { OK: "Replaced and checksum verified", BLOCKED: "Not running from a release file", ERROR: "Download failed or the checksum did not match; nothing replaced" }, [2, 3]) },
  { path: "self targets list", example: "agent-core self targets list", args: "", question: "Which targets does this machine know?", effect: "read", target: false, drivers: none, flags: [], exits: [0, 1, 3, 64],
    states: { OK: "Every entry valid and the default set", ATTENTION: "An entry invalid, no default, or no targets yet", ERROR: "List unreadable or not JSON" } },
  { path: "self targets add", example: "agent-core self targets add demo --team ledger --driver workspace --workspace https://chat.example.invalid", args: "<name>", question: "Add a target, or replace the one with this name", target: false, drivers: none, flags: ["team", "driver", "workspace", "admin", "token-file"], ...change(
    { OK: "Written; the first target added also becomes the default", BLOCKED: "The entry would not be valid; nothing written", ERROR: "List unwritable" }, [2, 3]) },
  { path: "self targets use", example: "agent-core self targets use demo", args: "<name>", question: "Make this target the default", target: false, drivers: none, flags: [], ...change(
    { OK: "Default set", BLOCKED: "The entry is not valid", ERROR: "List unwritable" }, [2, 3]) },
];
export const fileOf = (entry: Entry): string => entry.path.replaceAll(" ", "-");
export type { Health, Deployment, Driver, Context } from "./contracts.ts";
import type { Context } from "./contracts.ts";
export interface Command { beforeTarget?: (context: Context) => void; run?: (context: Context) => Promise<Answer>; plan?: (context: Context) => Promise<Planned | Answer> }
export const valued = new Set(["zone", "connectors", "groups", "target", "team", "pin", "command", "shortcuts", "zip", "sha256", "driver", "workspace", "admin", "token-file", "record", "user", "from", "to", "limit", "file", ...agentFlags.map(flagOf), "add-skill", "remove-skill", "added-skills", "bot-token-file", ...modelValued]);
export const usageOf = (entry: Entry) => `agent-core ${entry.path}${entry.args === "" ? "" : ` ${entry.args}`}${entry.flags.map((flag) => ` [--${flag}${valued.has(flag) ? ` <${flag}>` : ""}]`).join("")}${entry.target ? " [--target <name>]" : ""}${entry.effect === "change" ? " [--apply [--yes]]" : ""}${entry.interactive ? "" : " [--json]"}`;

export async function checked(entry: Entry, context: Context): Promise<Command> {
  const { args, flags } = context;
  const allowed = new Set(["json", "help", ...entry.flags, ...(entry.target ? ["target"] : []), ...(entry.effect === "change" ? ["apply", "yes"] : [])]);
  const unknown = Object.keys(flags).find((flag) => !allowed.has(flag));
  if (unknown !== undefined) throw new Usage(unknown === "target" ? `${entry.path} acts on no deployment and takes no --target` : `${entry.path} has no --${unknown}`);
  const spec = entry.args.split(" ").filter(Boolean);
  if (args.length > spec.length || args.length < spec.filter((arg) => arg.startsWith("<")).length) throw new Usage(`usage: ${usageOf(entry)}`);
  if (inImage && (flags["target"] !== undefined || (entry.path.startsWith("self ") && entry.path !== "self version"))) throw new Usage(imageOnly);
  if (flags["yes"] === true && flags["apply"] !== true) throw new Usage("--yes answers --apply's question; pass --apply too");
  if (flags["apply"] === true && flags["yes"] !== true && !process.stdin.isTTY) throw new Usage("--apply asks before it changes anything and stdin is not a terminal; pass --yes to answer it in a script");
  const command = await import(`./commands/${fileOf(entry)}.ts`) as Command;
  command.beforeTarget?.(context);
  context.driver ??= await driverFor(entry, context);
  if (context.target !== undefined) context.where = context.target.name;
  const acting = context.driver?.name ?? (inImage && entry.effect === "build" ? "image" : undefined);
  if (acting !== undefined && !entry.drivers.includes(acting)) throw new Problem("BLOCKED", `${entry.path} is not available ${acting === "image" ? "inside the image, which carries no checkout and cannot change the deployment that runs it" : `on the ${acting} driver`}`);
  return command;
}

// Only catalogue words, never a failed command's arguments or an upstream message.
export function nextStep(entry: Entry | undefined, state: Answer["state"]): string {
  if (!entry) return "agent-core --help";
  if (inImage && entry.drivers.includes("image") && entry.path !== "status" && state !== "ATTENTION") return "agent-core status";
  if (!inImage && entry.target && state === "ERROR") return "agent-core self targets list";
  return `agent-core ${entry.path.split(" ")[0] ?? entry.path} --help`;
}
