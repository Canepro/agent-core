import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import type { Line, Size } from "./terminal.ts";
import { fit } from "./text.ts";

export interface Row {
  id: string;
  owner: string;
  summary: string;
  active: boolean;
  readOnly?: Answer;
}

export interface Screen {
  list?: Answer;
  failure?: Answer;
  time?: string;
  listTime?: string;
  showAll: boolean;
  total: number;
  activeCount: number;
  matches: Row[];
  query: string;
  index: number;
  searching: boolean;
  busy: boolean;
  help: boolean;
  detail?: { id: string; answer?: Answer };
  scroll: number;
}

// End an unfinished terminal sequence at the edge of its field, before joining text.
export const field = (value: string) => fit(value, Infinity);

export function bar(context: Context, screen: Screen, { columns }: Size): string {
  const where = field(context.where);
  const driver = field(context.driver?.name ?? "");
  const team = field(context.target?.team ?? "");
  const status = screen.busy ? "Reading…" : screen.failure?.state === "ERROR" ? "Engine not answering" : "";
  const fields = [driver, team, screen.time && `Last read ${screen.time}`, status].filter(Boolean);
  const full = [where, ...fields].join(" | ");
  if (full.length <= columns) return full;
  const end = fields.join(" ");
  const space = Math.max(2, columns - end.length - 1);
  const name = where.length <= space ? where : fit(where, space - 1) + "…";
  return `${name} ${end}`;
}

// Wrap command evidence at word boundaries. A long unbroken field still makes progress.
function wrap(value: string, width: number): string[] {
  let rest = field(value);
  const lines = [];
  while (rest) {
    const head = fit(rest.slice(0, width * 4), width);
    const split = head.lastIndexOf(" ");
    const line = head.length < rest.length && rest[head.length] !== " " && split > 0 ? head.slice(0, split) : head;
    if (!line) break;
    lines.push(line);
    rest = rest.slice(line.length).trimStart();
  }
  return lines;
}

export function answerLines(answer: Answer, columns: number, list = false): Line[] {
  const lines = [`${answer.state}  ${field(answer.answer)}`, ...(list ? [] : answer.evidence ?? []), ...(answer.plan ?? [])];
  if (answer.next) lines.push("Next  " + field(answer.next));
  return lines.flatMap((line, i) => wrap(line, columns).map((text): Line => ({ text, style: i === 0 ? "bold" : undefined })));
}

const keys = [
  "Agents   Starts on active (listening) agents. Enter opens full details.",
  "Scope    a toggles between active agents and all agents.",
  "Move     Arrow keys or j / k to select an agent or scroll details",
  "Search   / Filter by ID, owner or state. Backspace deletes one character.",
  "         Letters like a, q and r type into search. Esc clears the filter.",
  "         Arrow keys select a match. Enter opens it.",
  "Read     r Refresh now. Automatic refresh pauses during search and changes.",
  "Changes  c Create   s Set fields   d Remove (permanently retires the ID)",
  "         Enter edits a field or toggles host-ref. x omits a field.",
  "         p Preview. Scroll with arrows. Type y or yes and Enter to apply.",
  "         Esc or Ctrl-C cancels before applying. Never paste a token.",
  "Back     Esc returns to the list or closes help. ? toggles help.",
  "Exit     q Quit or Ctrl-C interrupt. Ctrl-Z does nothing.",
  "",
  "Owner    Where you manage the agent",
  "         admin   Run agent-core agents --help to see the commands.",
  "         page    Use the Agents page.",
  "         file    Ask the operator to edit the registry file.",
  "",
  "If the terminal freezes after a forced exit, type reset and press Enter.",
];

function emptyMessage({ query, searching, showAll, total, activeCount }: Screen): string {
  if (total === 0) return "No agents on this target.";
  if (query) {
    return !searching && !showAll && total > activeCount
      ? "No active matches. Esc clears the filter, or press a to show all."
      : "No matches. Esc clears the filter.";
  }
  return !showAll
    ? `No active agents (${total} inactive ${total === 1 ? "agent" : "agents"}). Press a to show all.`
    : "No agents on this target.";
}

function listLines(screen: Screen, columns: number, height: number): Line[] {
  const { matches, index } = screen;
  if (!matches.length) return wrap(emptyMessage(screen), columns).map(text => ({ text }));
  const row = (at: number): Line[] => {
    const agent = matches[at];
    if (!agent) return [];
    const prefix = (at === index ? "> " : "  ") + fit(agent.owner, 5, true) + "  ";
    return wrap(agent.summary, columns - 9).map((line, i) => ({
      text: (i === 0 ? prefix : "         ") + line,
      style: at === index ? "selected" : undefined,
    }));
  };
  const lines = row(index);
  for (let i = index - 1; i >= 0 && lines.length < height; i--) {
    const earlier = row(i);
    if (lines.length + earlier.length > height) break;
    lines.unshift(...earlier);
  }
  for (let i = index + 1; i < matches.length && lines.length < height; i++) {
    const later = row(i);
    if (lines.length + later.length > height) break;
    lines.push(...later);
  }
  return lines;
}

export function draw(screen: Screen, { columns, rows }: Size): Line[] {
  const { detail, list, failure, matches, index, query, searching, showAll, total, activeCount } = screen;
  const body: Line[] = [];
  const height = rows - 2; // Target bar and footer.
  const toggle = showAll ? "a Active only" : "a Show all";
  const actions = "c Create  s Set  d Remove";
  let footer = `↑↓  ${toggle}  / Find  Enter Open  r Refresh  ? Help  q Quit`;
  if (screen.help) {
    body.push({ text: "Keyboard help", style: "bold" }, { text: "" }, ...keys.map(text => ({ text })));
    footer = "Esc Back   ? Close help   q Quit";
  } else {
    if (failure) {
      body.push(...answerLines(failure, columns));
      if (list) body.push({ text: `Last list from ${screen.listTime ?? ""}`, style: "bold" });
    }
    if (detail && !failure) {
      body.push({ text: `Agent details   ${field(detail.id)}`, style: "bold" }, { text: "" });
      const lines = detail.answer ? answerLines(detail.answer, columns) : [{ text: "Reading details..." }];
      screen.scroll = Math.min(screen.scroll, Math.max(0, lines.length - height + body.length));
      body.push(...lines.slice(screen.scroll, screen.scroll + height - body.length));
      footer = `↑↓ Scroll  ${actions}  Esc Back  r Refresh  ? Help  q Quit`;
    } else if (list) {
      body.push(...answerLines(list, columns, true));
      const scope = showAll ? `All (${total}, ${activeCount} active)` : `Active (${activeCount} of ${total})`;
      const position = matches.length ? `${index + 1} of ${matches.length}` : query ? "0 matches" : "0 shown";
      body.push({ text: searching || query ? `Search: ${query}${searching ? "_" : ""}` : "/ Find an agent by ID, owner or state" },
        { text: searching || failure || screen.busy ? "" : actions }, { text: `  Owner  Agent and state   ·   ${scope}   ·   ${position}`, style: "bold" });
      body.push(...listLines(screen, columns, height - body.length));
      if (searching) footer = "↑↓ Move   Enter Open   Backspace Edit   Esc Clear   Ctrl-C Exit";
      else if (query) footer = `↑↓  ${toggle}  / Search  Esc Clear  Enter Open  r Refresh  ? Help  q Quit`;
    } else if (!failure) body.push({ text: "Reading agents..." });
    if (failure) footer = "r Retry   ? Help   q Quit";
    if (screen.busy && !detail) {
      footer = "Wait for the list to load before pressing Enter.   " + (searching ? "Ctrl-C Exit" : "? Help   q Quit");
    }
  }
  while (body.length < height) body.push({ text: "" });
  return [...body.slice(0, height), { text: footer, style: "bold" }];
}
