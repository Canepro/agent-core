import { listen, type Press } from "./keys.ts";
import { fit } from "./text.ts";

export interface Size { columns: number; rows: number }
export interface Line { text: string; style?: "selected" | "bold" }
export interface View {
  bar(size: Size): string;
  command: string;
  rows(size: Size): readonly Line[];
  key(press: Press, redraw: () => void): "quit" | "cancel" | undefined;
  start?(redraw: () => void): () => void;
  onError?(error: unknown): void;
}

type Exit = 0 | 3 | 129 | 130 | 131 | 143 | 146 | 148;
const alternate = "\x1b[?1049h\x1b[?25l\x1b[?7l";
const normal = "\x1b[?7h\x1b[?25h\x1b[?1049l";
const reset = "\x1b[0m";
const afterClose = () => { if ((process.exitCode ?? 0) === 0) process.exitCode = 3; setImmediate(() => process.exit()); };

export function terminalRefusal(): "terminal-required" | undefined {
  const term = process.env["TERM"];
  if (!process.stdin.isTTY || !process.stdout.isTTY || !term || term === "dumb") return "terminal-required";
  return;
}

function minimum(size: Size, command: string): Line[] {
  const lines: Line[] = [];
  for (const words of [`Terminal ${size.columns}x${size.rows}. Needs 80x24.`, command]) {
    let rest = fit(words, Infinity);
    while (rest && lines.length < size.rows) {
      const text = fit(rest, size.columns);
      if (!text) break;
      lines.push({ text });
      rest = rest.slice(text.length);
    }
  }
  return lines;
}

function frame(view: View, size: Size, styles: boolean) {
  const { columns, rows } = size;
  const bar: Line = { text: view.bar(size), style: "bold" };
  const floor = columns < 80 || rows < 24;
  const body = floor ? minimum(size, view.command) : view.rows(size);
  let screen = "\x1b[2J";
  for (const [i, line] of [bar, ...body].slice(0, rows).entries()) {
    const text = fit(line.text, columns);
    screen += `\x1b[${i + 1};1H`;
    if (styles && line.style) {
      screen += (line.style === "selected" ? "\x1b[7m" : "\x1b[1m") + text + reset;
    } else screen += text;
  }
  return { screen, floor };
}

function attempt(action: () => void) {
  try { action(); } catch { /* The terminal may already be gone. */ }
}

/** The caller does its target checks before opening, and reports the result after restore. */
export function runTerminal(view: View): Promise<Exit | "terminal-required"> {
  const reason = terminalRefusal();
  if (reason) return Promise.resolve(reason);
  const { stdin, stdout } = process;
  const styles = !process.env["NO_COLOR"];
  return new Promise(resolve => {
    let closed = false;
    let stopKeys: (() => void) | undefined;
    let stopRefresh: (() => void) | undefined;
    let atFloor = false;
    const lost = () => { restore(129); };
    const interrupt = () => { restore(130); };
    const terminate = () => { restore(143); };
    const quit = () => { restore(131); };
    const suspend = () => { restore(process.platform === "darwin" || process.platform === "freebsd" ? 146 : 148); };
    const exiting = () => { restore(3); };

    function failed(error: unknown) {
      if (closed) return;
      restore(3);
      // Error names, messages and stacks can all contain untrusted text.
      let name = "Error";
      attempt(() => {
        const types = [TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, AggregateError];
        name = types.find(type => error instanceof type)?.name ?? name;
      });
      attempt(() => {
        const { stderr } = process;
        stderr.once("error", lost);
        stderr.write(fit("ERROR " + name, 80) + "\n", err => { if (!err) stderr.off("error", lost); });
      });
      attempt(() => view.onError?.(error));
    }

    function restore(code: Exit) {
      if (closed) return;
      closed = true;
      attempt(() => stopRefresh?.());
      attempt(() => stopKeys?.());
      attempt(() => stdin.setRawMode(false));
      attempt(() => stdout.write((styles ? reset : "") + normal));
      stdin.off("end", lost).off("close", lost);
      stdout.off("resize", redraw);
      process.off("SIGINT", interrupt).off("SIGTERM", terminate).off("SIGHUP", lost).off("SIGQUIT", quit).off("SIGTSTP", suspend)
        .off("uncaughtException", failed).off("unhandledRejection", failed).off("exit", exiting);
      process.on("uncaughtException", afterClose).on("unhandledRejection", afterClose);
      // A failed restore write can emit error on the next tick.
      setImmediate(() => {
        stdin.off("error", lost);
        stdout.off("error", lost);
      });
      resolve(code);
    }

    function write(bytes: string): boolean {
      if (closed) return false;
      try {
        stdout.write(bytes, error => { if (error) lost(); });
      } catch { lost(); }
      return !closed;
    }

    function redraw() {
      if (closed) return;
      try {
        const next = frame(view, { columns: stdout.columns, rows: stdout.rows }, styles);
        if (write(next.screen)) atFloor = next.floor;
      } catch (error) { failed(error); }
    }

    function start() {
      stopRefresh = view.start?.(redraw);
      // A synchronous redraw during start can finish before the stop function is returned.
      if (closed) attempt(() => stopRefresh?.());
      else redraw();
    }

    function receive(press: Press) {
      if (closed) return;
      if (atFloor && press.action !== "quit" && press.action !== "interrupt" && press.action !== "escape") return;
      try {
        const result = view.key(press, redraw);
        if (press.action === "interrupt" && result !== "cancel") interrupt();
        else if (result === "quit") restore(0);
      } catch (error) { failed(error); }
    }

    process.off("uncaughtException", afterClose).off("unhandledRejection", afterClose);
    process.on("SIGINT", interrupt).on("SIGTERM", terminate).on("SIGHUP", lost).on("SIGQUIT", quit).on("SIGTSTP", suspend)
      .on("uncaughtException", failed).on("unhandledRejection", failed).on("exit", exiting);
    stdin.on("end", lost).on("close", lost).on("error", lost);
    stdout.on("resize", redraw).on("error", lost);
    try {
      stdin.setRawMode(true);
      if (!write(alternate)) return;
      stopKeys = listen(stdin, receive);
      start();
    } catch (error) { failed(error); }
  });
}
