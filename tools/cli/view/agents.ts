import { agentViewState } from "../agents.ts";
import { catalogue, checked, type Context } from "../catalogue.ts";
import { type Answer, unexpected } from "../output.ts";
import { change } from "./change.ts";
import { bar, draw, field, type Row, type Screen } from "./draw.ts";
import type { View } from "./terminal.ts";
import { fit } from "./text.ts";

async function read(parent: Context, id?: string): Promise<Answer> {
  const path = id === undefined ? "agents list" : "agents show";
  const entry = catalogue.find(candidate => candidate.path === path);
  const context = { ...parent, args: id === undefined ? [] : [id] };
  if (!entry) throw new Error("Missing command");
  try {
    const command = await checked(entry, context);
    if (!command.run) throw new Error("Missing read");
    context.where = field(context.where);
    return await command.run(context);
  } catch (error) {
    return unexpected(error, true);
  }
}

// The advice is in the command's evidence. The JSON rows deliberately omit custody.
function records(answer: Answer): Row[] {
  return (answer.rows ?? []).map((row, index) => {
    const summary = answer.evidence?.[index];
    if (!row || typeof row !== "object" || !("id" in row) || typeof row.id !== "string"
      || !("source" in row) || typeof row.source !== "string" || summary === undefined) throw new Error("Invalid list");
    const state = agentViewState(row);
    return { id: row.id, owner: field(row.source), summary: field(state.summary ?? summary), active: state.active, readOnly: state.readOnly };
  });
}

export function agentsView(context: Context): View {
  const screen: Screen = {
    showAll: false, total: 0, activeCount: 0, matches: [], index: 0, query: "", searching: false, help: false, busy: false, scroll: 0,
  };
  let rows: Row[] = [];
  let actionView: ReturnType<typeof change> | undefined;
  let stopped = false;
  // Restore can run during any await, including a list read before a detail read.
  const active = () => !stopped;
  let timer: NodeJS.Timeout | undefined;
  let redraw: () => void;
  let small = false;

  function filter() {
    const id = screen.matches[screen.index]?.id;
    const needle = screen.query.toLowerCase();
    const activeRows = rows.filter(row => row.active);
    screen.total = rows.length;
    screen.activeCount = activeRows.length;
    const scoped = screen.showAll ? rows : activeRows;
    screen.matches = scoped.filter(row => `${row.owner} ${row.summary}`.toLowerCase().includes(needle));
    screen.index = Math.max(0, screen.matches.findIndex(row => row.id === id));
  }

  function schedule() {
    clearTimeout(timer);
    if (active() && !screen.searching && !screen.busy && !actionView) {
      timer = setTimeout(() => { void refresh(); }, 30_000);
    }
  }

  function failed(answer: Answer) {
    screen.detail = undefined;
    screen.searching = false;
    screen.failure = answer;
  }

  async function refresh(open?: string) {
    if (screen.busy || !active()) return;
    screen.busy = true;
    clearTimeout(timer);
    if (open !== undefined) screen.detail = { id: open };
    if (screen.list || screen.failure) redraw();
    try {
      if (open === undefined) {
        const list = await read(context);
        if (!active()) return;
        if (!list.rows) { failed(list); return; }
        rows = records(list);
        screen.list = list;
        screen.listTime = screen.time = new Date().toTimeString().slice(0, 8);
        screen.failure = undefined;
        filter();
        if (screen.detail && !rows.some(row => row.id === screen.detail?.id)) screen.detail = undefined;
      }
      const detail = screen.detail;
      if (detail) {
        const answer = await read(context, detail.id);
        if (!active() || screen.detail !== detail) return;
        if (!answer.rows) { failed(answer); return; }
        screen.time = new Date().toTimeString().slice(0, 8);
        detail.answer = answer;
      }
    } finally {
      screen.busy = false;
      if (active()) { schedule(); redraw(); }
    }
  }

  function move(delta: number) {
    if (screen.detail) screen.scroll = Math.max(0, screen.scroll + delta);
    else screen.index = Math.max(0, Math.min(screen.matches.length - 1, screen.index + delta));
  }

  return {
    start(paint) {
      redraw = paint;
      void refresh();
      return () => { stopped = true; clearTimeout(timer); };
    },
    bar(size) {
      small = size.columns < 80 || size.rows < 24;
      return bar(context, screen, size);
    },
    command: "Read the same rows: agent-core agents list" + (context.target ? ` --target ${field(context.where)}` : ""),
    rows: size => actionView && !screen.help ? actionView.rows(size) : draw(screen, size),
    key(press) {
      const { action, text } = press;
      if (actionView && !screen.help) {
        if (action === "help" && actionView.help()) screen.help = true;
        else {
          const event = actionView.key(press);
          if (event === "ignore") return;
          if (event === "quit" || event === "cancel") return event;
          if (event === "close") { actionView = undefined; schedule(); }
        }
        redraw();
        return;
      }
      if (action === "interrupt") return;
      if (action === "quit" && (!screen.searching || small)) return "quit";
      if (screen.help) {
        if (action === "escape" || action === "help") screen.help = false;
      } else if (action === "escape") {
        if (screen.detail) screen.detail = undefined;
        else { screen.query = ""; screen.searching = false; filter(); schedule(); }
      } else if (action === "enter") {
        const row = screen.matches[screen.index];
        if (row && !screen.detail && !screen.busy && !screen.failure) {
          screen.searching = false;
          screen.scroll = 0;
          void refresh(row.id);
          return;
        }
      } else if (screen.searching && (action === "backspace" || (text >= " " && !text.startsWith("\x1b")))) {
        screen.query = action === "backspace" ? Array.from(screen.query).slice(0, -1).join("") : fit(screen.query + text, 64);
        filter();
      } else if (action === "down" || action === "right") move(1);
      else if (action === "up" || action === "left") move(-1);
      else if (action === "help") screen.help = true;
      else if (action === "scope" && screen.list && !screen.detail && !screen.failure) { screen.showAll = !screen.showAll; filter(); }
      else if (action === "search" && screen.list && !screen.detail && !screen.failure) { screen.searching = true; schedule(); }
      else if (action === "refresh") { void refresh(); return; }
      else if ((action === "create" || action === "set" || action === "remove") && screen.list && !screen.busy && !screen.failure) {
        const row = screen.detail ? rows.find(item => item.id === screen.detail?.id) : screen.matches[screen.index];
        if (action === "create" || row) {
          clearTimeout(timer);
          actionView = change(context, action, row, redraw, () => {
            screen.detail = undefined;
            void refresh();
          });
        }
      }
      redraw();
      return;
    },
  };
}
