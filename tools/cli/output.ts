import { AdminError } from "../../service/admin-client/client.ts";

export type State = "OK" | "ATTENTION" | "BLOCKED" | "ERROR";

export interface Answer {
  state: State; answer: string;
  evidence?: string[]; plan?: string[]; next?: string;
  /** A read's records, which --json prints whole, as `rows`. */
  counts?: Record<string, number>;
  rows?: unknown[]; added?: unknown[]; receipt?: unknown; usage?: unknown;
  /** With rows: whether more records match than `rows` holds. */
  truncated?: boolean;
}

/** A change's plan: one line per effect on the exact target, and how to apply it. */
export interface Planned { summary: string; lines: string[]; apply(): Promise<Answer> }

export const confirmation = (where: string) => ({
  question: `Apply to ${where}? [y/N] `,
  accepts: (answer: string) => /^(y|yes)$/i.test(answer.trim()),
});
export const preview = (plan: Planned, where: string): Answer => ({ state: "OK", answer: `Plan: ${plan.summary} on ${where}`, plan: plan.lines });
export const declined: Answer = { state: "ATTENTION", answer: "Not applied, nothing changed" };

/** A failure whose message is safe to print: ids, counts and setting names only. */
export class Problem extends Error {
  readonly state: State; readonly next: string | undefined;
  constructor(state: State, message: string, next?: string) { super(message); this.state = state; this.next = next; }
}

/** A usage error, exit 64. */
export class Usage extends Error {}

export const exitCodes: Record<State, number> = { OK: 0, ATTENTION: 1, BLOCKED: 2, ERROR: 3 };

const colours: Record<State, string> = { OK: "32", ATTENTION: "33", BLOCKED: "31", ERROR: "31" };

function block(label: string, lines: string[], colour: boolean): string[] {
  const head = colour ? `\u001b[1m${label.padEnd(10)}\u001b[0m` : label.padEnd(10);
  return lines.map((line, index) => `${index === 0 ? head : " ".repeat(10)}${line}`);
}

/** Show one shell word on the Next line, escaping controls and hiding URL credentials and query values even inside flags. */
export function shown(word: string): string {
  const safe = word.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/gi, "$1REDACTED@").replace(/(:\/\/[^?]*\?|&)([^=&\s]+)=[^&\s]*/g, "$1$2=REDACTED")
    .replace(/\p{Control}/gu, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return /^[A-Za-z0-9_./:@,+-][A-Za-z0-9_./:@=,+-]*$/.test(safe) ? safe : `'${safe.replaceAll("'", "'\\''")}'`;
}

/** The answer as people read it; colour only when stdout is a terminal and NO_COLOR is unset. */
export function render(answer: Answer, colour: boolean): string {
  const word = colour ? `\u001b[${colours[answer.state]}m${answer.state.padEnd(10)}\u001b[0m` : answer.state.padEnd(10);
  return [`${word}${answer.answer}`, ...block("Evidence", answer.evidence ?? [], colour), ...block("Plan", answer.plan ?? [], colour), ...block("Next", answer.next === undefined ? [] : [answer.next], colour)].join("\n");
}

export const payload = (answer: Answer): string => JSON.stringify({
  schema: 1, state: answer.state, answer: answer.answer, evidence: answer.evidence ?? [], plan: answer.plan ?? null, next: answer.next ?? null,
  ...(answer.counts === undefined ? {} : { counts: answer.counts }),
  ...(answer.receipt === undefined ? {} : { receipt: answer.receipt }), ...(answer.usage === undefined ? {} : { usage: answer.usage }), ...(answer.rows === undefined ? {} : { rows: answer.rows }), ...(answer.added === undefined ? {} : { added: answer.added }), ...(answer.truncated === undefined ? {} : { truncated: answer.truncated }),
});

/** An error the CLI did not raise itself, by class and code only: its message can carry an upstream body. */
export function unexpected(error: unknown, rethrowUnknown = false): Answer {
  if (error instanceof Problem) return { state: error.state, answer: error.message, ...(error.next === undefined ? {} : { next: error.next }) };
  // The engine's admin API refused, or could not be reached: its fixed code, the fields it named and its revision.
  if (error instanceof AdminError) {
    // A 4xx is the engine's refusal, and so is a local one (the bearer's file, the origin), which has no status.
    const status = error.status;
    const failed = status === undefined ? ["timeout", "unreachable"].includes(error.code) : status < 400 || status >= 500;
    const state = failed ? "ERROR" : "BLOCKED";
    const evidence = [...(error.fields === undefined || error.fields.length === 0 ? [] : [`fields: ${error.fields.join(", ")}`]), ...(error.revision === undefined ? [] : [`revision: ${String(error.revision)}`])];
    return { state, answer: `${status === undefined ? "No answer from the engine's admin API" : `The engine answered ${String(status)}`}: ${error.code}`, ...(evidence.length === 0 ? {} : { evidence }) };
  }
  if (rethrowUnknown) throw error;
  const code = (error as { code?: unknown } | null)?.code;
  const name = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "error";
  return { state: "ERROR", answer: `Unexpected ${name}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (${code})` : ""}` };
}
