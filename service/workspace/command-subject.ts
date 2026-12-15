import { createHash } from "node:crypto";
import { WORKSPACE_TOOLS } from "@mastra/core/workspace";
import { commandApprovalBlocks, commandApprovalText } from "../token-agent/command-blocks.ts";
import type { FilesReach } from "./thread-files.ts";
import type { ApprovalSubject, Scope } from "./subject.ts";

// A command an agent asks to run in its box (ADR 0071), as an approval subject: one consent covers running commands
// in this conversation, so a card may offer once, this conversation or always in this room, and a standing approval
// of kind `computer` may cover later commands. Nothing parses the command: every command the box runs is held to the
// same wall (no network, no secrets, the room's files read-only, only this thread's files writable), so the consent
// is to that wall, never to one command line. The card shows the exact command, scrubbed, never the model's
// description of it.

export const commandTool = WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND;
export const maxCommandChars = 4096;

// An offline command may reuse consent only for the same set of mounted folders.
// An older card without a key cannot prove which folders it showed.
export const offlineCommandKey = (reach: FilesReach) => "files:" + reach;
export const commandFilesMatch = (key: string | undefined, reach: FilesReach): boolean =>
  key !== undefined && (!key.startsWith("files:") || key === offlineCommandKey(reach));

const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const keys = ["command", "cwd", "description", "tail", "timeout"] as const;

/** Why a command's arguments cannot be run at all, or undefined: checked before any card and again before it runs. */
export function commandRefusal(args: Record<string, unknown>): string | undefined {
  const { command, cwd, timeout, tail, description } = args;
  if (args["background"] === true) return "command-background";
  if (typeof command !== "string" || command.trim() === "" || command.length > maxCommandChars || command.includes("\0")) return "command-invalid";
  if (cwd !== undefined && cwd !== null && (typeof cwd !== "string" || cwd.length > 1024 || cwd.includes("\0"))) return "command-cwd-invalid";
  if (timeout !== undefined && timeout !== null && (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout < 1)) return "command-timeout-invalid";
  if (tail !== undefined && tail !== null && (typeof tail !== "number" || !Number.isInteger(tail) || tail < 0)) return "command-invalid";
  if (description !== undefined && description !== null && typeof description !== "string") return "command-invalid";
  return undefined;
}

/** The arguments a command's approval covers: its known keys, nothing empty, in a fixed order. */
export function commandArgs(args: unknown): Record<string, unknown> {
  const given = record(args);
  return Object.fromEntries(keys.filter((key) => given[key] !== undefined && given[key] !== null).map((key) => [key, given[key]]));
}

export const commandSubject: ApprovalSubject = {
  kind: "command",
  canonical: (call) => {
    const given = record(call.args);
    const refusal = commandRefusal(given);
    if (refusal !== undefined) return { ok: false, reason: refusal };
    const args = commandArgs(given);
    return { ok: true, args, argsSha256: createHash("sha256").update(JSON.stringify([call.toolName, args])).digest("hex") };
  },
  card: (call, offered, linkHosts) => {
    const shown = call.command;
    if (shown === undefined) throw new Error("command-card-unprepared");
    const card = { agentId: call.agentId, actionId: call.actionId, offered, agentName: call.agentName, named: call.named, hours: call.hours, dm: call.dm === true, ...shown };
    return { msg: commandApprovalText(card, linkHosts), blocks: commandApprovalBlocks(call.steps, card, call.appId, linkHosts) };
  },
  scopes: ({ subjectKey }) => new Set<Scope>(subjectKey === undefined || subjectKey.startsWith("files:") || subjectKey.startsWith("room:") ? ["once", "thread", "room"]
    : subjectKey.startsWith("conversation:") ? ["once", "thread"] : ["once"]),
  standing: () => ({ kind: "computer" }),
};
