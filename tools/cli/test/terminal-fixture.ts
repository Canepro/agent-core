import { runTerminal, terminalRefusal } from "../view/terminal.ts";

const reason = terminalRefusal();
if (reason) {
  process.stdout.write(reason);
  process.exitCode = 64;
} else {
  let actions = "";
  let escapes = 0;
  const code = await runTerminal({
    command: "agent-core agents list",
    bar: () => "sample | remote | team | 12:00",
    rows: () => {
      if (actions.endsWith("x")) throw Object.assign(new TypeError("draw\x1b[7A"), { name: "fake\nname" });
      return [{ text: "agent-\x1b[7A42 | \x1b]52;c;Zg==\x07OK", style: "selected" }, { text: `${escapes}:${actions}!` }];
    },
    start: redraw => {
      const id = setInterval(redraw, 60_000);
      return () => { clearInterval(id); };
    },
    key: ({ action, text }, redraw) => {
      if (action === "quit") return "quit";
      if (text === "u") setImmediate(() => { throw new Error("uncaught"); });
      if (text === "p" || text === "2") void Promise.reject(new Error("rejected"));
      if (text === "2" || text === "z") void Promise.reject(new Error("second\x1b]52;c;Zg==\x07\x1b[31mRED"));
      if (text === "z") return "quit";
      if (text === "e") process.exit(7);
      if (action === "escape") escapes++;
      else actions += action === "text" ? text : action;
      redraw();
      return;
    },
  });
  process.exitCode = code === "terminal-required" ? 64 : code;
}
