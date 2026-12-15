// Reads the access ledger (ADR 0047): who read a record through the bot, or
// what a person's questions read, and when. It prints references only:
// times, usernames, user, room, thread and run ids, tool names, record ids,
// outcomes and the label of the credential used, never a record's content.

import type { Context } from "../catalogue.ts";
import { type Entry, type Query, systems } from "../../../service/ledger.ts";
import { type Answer, Usage } from "../output.ts";
import { driverOf, step } from "../shared.ts";

const aliases: Record<string, string> = { rc: "rocketchat" };
const systemName = /^[a-z][a-z0-9-]{0,31}$/;
const types = ["ticket", "account", "attachment", "kb-article", "deal", "workspace", "issue", "release", "file", "compare", "folder", "thread"];
const day = /^\d{4}-\d{2}-\d{2}$/;

/** --record <system>:<id> or <system>:<type>:<id>; the id may hold colons, as a GitHub file's does. */
function recordOf(value: string): NonNullable<Query["record"]> {
  const [head = "", ...rest] = value.split(":");
  const system = aliases[head] ?? (systemName.test(head) ? head : undefined);
  if (system === undefined || rest.length === 0) throw new Usage(`--record takes <system>:<id> or <system>:<type>:<id>; active systems: ${systems.join(", ")} (rc for short)`);
  const typed = rest.length > 1 && types.includes(rest[0] ?? "");
  const id = (typed ? rest.slice(1) : rest).join(":");
  if (!/^[\w.@#/:+-]{1,300}$/.test(id)) throw new Usage("--record has an id with characters no record id holds");
  return { system, ...(typed ? { type: rest[0] } : {}), id };
}

/** A date (UTC midnight) or a UTC time; with `end`, a date means the end of that day. */
function timeOf(flag: string, value: string, end: boolean): Date {
  const time = new Date(day.test(value) ? `${value}T00:00:00Z` : value);
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z)?$/.test(value) || Number.isNaN(time.getTime())) throw new Usage(`--${flag} takes a date such as 2026-11-10, or a UTC time such as 2026-11-10T14:30Z`);
  return end && day.test(value) ? new Date(time.getTime() + 86_400_000) : time;
}

export function queryOf(flags: Context["flags"]): Query {
  const text = (name: string) => typeof flags[name] === "string" ? flags[name] : undefined;
  const record = text("record"), user = text("user"), from = text("from"), to = text("to"), limit = text("limit") ?? "100";
  if (record === undefined && user === undefined) throw new Usage("ledger needs --record <system>:<id>, --user <username>, or both");
  if (user !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(user)) throw new Usage("--user takes a Rocket.Chat username");
  if (!/^\d{1,4}$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000) throw new Usage("--limit takes a number from 1 to 1000");
  return { ...(record === undefined ? {} : { record: recordOf(record) }), ...(user === undefined ? {} : { username: user }), ...(from === undefined ? {} : { from: timeOf("from", from, false) }), ...(to === undefined ? {} : { to: timeOf("to", to, true) }), limit: Number(limit) };
}

function recordLabel(record: NonNullable<Query["record"]>): string {
  return [record.system, ...(record.type === undefined ? [] : [record.type]), record.id].join(":");
}

const line = (row: Entry): string[] => [
  row.at.toISOString().replace(/\.\d{3}Z$/, "Z"), row.username, row.via === "trigger" ? "trigger" : "asked", row.tool,
  row.recordId === null ? `${row.system}: no record` : `${row.system}:${row.recordType ?? ""}:${row.recordId}`,
  `${row.outcome}${row.status === null ? "" : ` ${String(row.status)}`}${row.excluded > 0 ? `, ${String(row.excluded)} excluded` : ""}`, row.identity,
];

function table(rows: Entry[]): string[] {
  const header = ["time (UTC)", "user", "how", "tool", "record", "outcome", "credential"];
  const all = [header, ...rows.map(line)];
  const widths = all[0]?.map((_, column) => Math.max(...all.map((cells) => cells[column]?.length ?? 0))) ?? [];
  return all.map((cells) => cells.map((cell, column) => column === cells.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)).join("  "));
}

export async function run(context: Context): Promise<Answer> {
  const query = queryOf(context.flags);
  const asked = [query.record === undefined ? "" : `record ${recordLabel(query.record)}`, query.username === undefined ? "" : `user ${query.username}`].filter(Boolean).join(" and ");
  // The driver reads at most --limit rows and says whether more match, so the documented 1000 holds on every driver.
  const { rows, truncated } = await step(driverOf(context), "ledger")(query);
  const shown = rows.slice(0, query.limit);
  const json = shown.map((row) => ({ ...row, at: row.at.toISOString() }));
  if (shown.length === 0) return { state: "ATTENTION", answer: `No access ledger row on ${context.where} matches ${asked}`, rows: [], truncated: false };
  if (truncated) return { state: "ATTENTION", answer: `The newest ${String(shown.length)} access ledger rows on ${context.where} for ${asked}; more match, so narrow the dates or raise --limit`, evidence: table(shown), rows: json, truncated };
  return { state: "OK", answer: `${String(shown.length)} access ledger row(s) on ${context.where} for ${asked}, newest first`, evidence: table(shown), rows: json, truncated };
}
