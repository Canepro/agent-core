import { emitKeypressEvents, type Key, type ReadLineOptions } from "node:readline";
import type { ReadStream } from "node:tty";

const bindings = {
  c: "create", s: "set", d: "remove",
  a: "scope", j: "down", k: "up", "/": "search", r: "refresh", "?": "help", q: "quit",
} as const;

export interface Press {
  action: typeof bindings[keyof typeof bindings] | "left" | "right" | "enter" | "escape"
    | "interrupt" | "backspace" | "text";
  text: string;
}

function action(key: Key, text: string): Press["action"] | undefined {
  if ((key.ctrl && key.name === "c") || text === "\x03") return "interrupt";
  if (key.name === "escape") return "escape";
  switch (key.name) {
    case "return": case "enter": return "enter";
    case "backspace": return key.name;
    case "up": case "down": case "left": case "right": return key.name;
    default: break;
  }
  if (key.ctrl || !text || text < " ") return;
  return Object.hasOwn(bindings, text) ? bindings[text as keyof typeof bindings] : "text";
}

// Dispatch synchronously. A change key must put the view into its waiting
// state before readline delivers the rest of that same read.
export function listen(input: ReadStream, receive: (press: Press) => void): () => void {
  function press(char: string | undefined, key: Key) {
    let text = char ?? "";
    if (key.name !== "escape" && key.sequence?.[0] === "\x1b" && !"[O".includes(key.sequence[1] ?? "")) {
      receive({ action: "escape", text: "" });
      // An extra Esc precedes the key. CSI (Esc [) and SS3 (Esc O) belong to the key.
      text = key.sequence.slice(1);
    }
    const name = action(key, text);
    if (name) receive({ action: name, text });
  }
  const options: Pick<ReadLineOptions, "escapeCodeTimeout"> = { escapeCodeTimeout: 50 };
  // @ts-expect-error Node 22 reads the timeout here, but its types require a full line reader.
  emitKeypressEvents(input, options);
  input.on("keypress", press);
  input.resume();
  return () => { input.off("keypress", press); input.pause(); };
}
