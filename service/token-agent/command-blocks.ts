import type { LiveStep } from "../run.ts";
import { inRoomFiles } from "../workspace/shown-path.ts";
import type { Scope } from "../workspace/subject.ts";
import { approvalPlan, cardButtons, type Choices, choicesText, covers, forHours, inert, joined, markdown, placeOf, shown, stopWords } from "./approval-blocks.ts";
import type { Block } from "./transport.ts";

// The card a command waits on (ADR 0071): one consent for running this command, drawn from engine data only. It shows
// the exact command, scrubbed and made inert, never the model's description of it; where it runs; what a command can and
// cannot reach; who decides; and, under each button the card offers, what that choice covers.

/** Where a command runs: the thread's files (or a folder in them), the room's files read-only, or a scratch folder only. */
export type CommandWhere = { kind: "scratch" } | { kind: "thread"; path: string } | { kind: "room"; path: string };

export interface CommandCard {
  agentId: string; actionId: string; offered: ReadonlySet<Scope>; agentName: string; named: boolean; hours: number;
  /** The card is in a direct message with the bot. */
  dm?: boolean | undefined;
  /** The command, already scrubbed of secret shapes and the workspace root (commands.ts commandShown). */
  command: string;
  where: CommandWhere;
  /** Whether the room's saved files are mounted read-only beside the thread's: the boundary sentence says so. */
  roomFiles: boolean;
  internet?: { mode: string; hosts: readonly string[] };
}

const maxShown = 200;
/** A command as a card shows it: no backtick, line break, control or bidi character, made inert, cut whole to 200 characters. */
export function commandLine(text: string): string {
  const flat = text.replace(/[`\p{C}\p{Zl}\p{Zp}]/gu, " ");
  const chars = Array.from(flat);
  const cut = chars.length > maxShown ? `${chars.slice(0, maxShown - 3).join("")}...` : flat;
  return inert(cut);
}

const agentOf = (card: Pick<CommandCard, "agentName">): string => card.agentName.replace(/[@`\r\n]/g, "").trim().slice(0, 80) || "this agent";
const folderOf = (where: CommandWhere): string => {
  const path = where.kind === "scratch" ? "" : where.path.replace(/[`\r\n]/g, "").slice(0, 200);
  if (where.kind === "scratch") return "a temporary scratch folder, with no files kept";
  if (where.kind === "room") return `${inRoomFiles(where.path)} (read-only)`;
  return path === "" || path === "." ? "this thread's files" : `\`${path}\` in this thread's files`;
};

/** What a command can reach, in plain words: the honest boundary for this card's folders. */
export function boundaryLine(card: Pick<CommandCard, "where" | "roomFiles" | "dm">): string {
  if (card.where.kind === "scratch") return "Commands run in a temporary scratch folder that is thrown away afterwards. They cannot reach the internet, other rooms, any saved files, or anything on the server.";
  return card.roomFiles
    ? `Commands can read ${placeOf(card.dm === true).place}'s saved files and change or delete this thread's working files. They cannot change ${placeOf(card.dm === true).place}'s saved files, and cannot reach the internet, other rooms, or anything on the server.`
    : "Commands can change or delete this thread's working files. They cannot reach the internet, other rooms, any room's saved files, or anything on the server.";
}

/** What each choice covers for commands, and how to undo "Always in this room", under its own button. */
const commandChoices = (card: Pick<CommandCard, "agentName" | "hours" | "named" | "dm">): Choices => {
  const lets = covers(!card.named), run = `lets ${agentOf(card)} run commands`, { place } = placeOf(card.dm === true);
  return {
    once: "Only this run.",
    thread: lets(run, `in this thread without asking again, for ${forHours(card.hours)}.`),
    room: lets(run, `in any thread of ${place} without asking again, ${stopWords(!card.named, card.dm === true, "stop running commands without asking")}.`),
  };
};

function reach(card: CommandCard): string {
  if (!card.internet) return boundaryLine(card);
  const { mode, hosts } = card.internet;
  const list = inert(hosts.slice(0, 10).join(", ")) + (hosts.length > 10 ? ` and ${String(hosts.length - 10)} more` : "");
  const network = mode === "full" ? "This command can reach any public website." : `Commands can reach only these approved sites: ${list}.`;
  return network + " The box has no saved files.";
}

function question(card: CommandCard, linkHosts: ReadonlySet<string>): string {
  const who = card.named ? "Only a named approver can decide." : "Only the person who asked can decide.";
  return shown(`Let ${agentOf(card)} run this command?\n\n${reach(card)} ${who} Expires in ${forHours(card.hours)}.`, linkHosts);
}
// The command and its folder through the link rule with no host allowed: nothing in them can link.
const commandText = (card: CommandCard): string => shown(`Command:\n\`\`\`\n${commandLine(card.command)}\n\`\`\`\nRuns in ${folderOf(card.where)}.`, new Set());

export function commandApprovalText(card: CommandCard, linkHosts: ReadonlySet<string>): string {
  return joined([question(card, linkHosts), commandText(card), choicesText(card, commandChoices(card), linkHosts)]);
}

export function commandApprovalBlocks(steps: readonly LiveStep[], card: CommandCard, appId: string, linkHosts: ReadonlySet<string>): Block[] {
  return [approvalPlan(steps), markdown(question(card, linkHosts)), markdown(commandText(card)), ...cardButtons(card, appId, commandChoices(card), linkHosts)];
}
