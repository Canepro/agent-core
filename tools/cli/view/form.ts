import { agentListFlags } from "../agents.ts";
import type { Entry } from "../catalogue.ts";
import type { Press } from "./keys.ts";
import type { Line, Size } from "./terminal.ts";
import { fit } from "./text.ts";

const hints: Record<string, string> = {
  id: "New agent ID",
  "bot-user": "Bot user ID in Rocket.Chat",
  rooms: "Room IDs, separated by commas",
  "bot-token-file": "Absolute path to the bot token file only you can read. Never paste a token.",
  "host-ref": "Use the bot token already on the engine host (operator only).",
  "room-mode": "channels_only, channels_and_dm or dm_only",
  "only-listed-rooms": "off (any joined room) or on (only listed rooms)",
  askers: "everyone, only:ID,ID or except:ID,ID",
  model: "Available route (provider/model)",
  tools: "Tool names, separated by commas",
  skills: "Skill names, separated by commas",
  limits: "Question limits (at once,per hour,per day)",
  commands: "off, ask or allow",
  browser: "off, ask or allow",
  "connector-workspace-approval": "once or conversation for new room files and offline browser actions",
  "command-rooms": "Room IDs, separated by commas, or any",
  internet: "off, approved-sites or public",
  "approved-sites-file": "Absolute path to the list of approved sites",
  "instructions-file": "Absolute path to the instructions file",
  file: "Absolute path to a JSON file of agent fields, without tokens",
  name: "Display name",
};

export function agentForm(entry: Entry, selected?: string) {
  const first = ["bot-user", "rooms", "bot-token-file", "host-ref"];
  const fields = [...(selected === undefined ? ["id"] : []), ...first.filter(key => entry.flags.includes(key)),
    ...entry.flags.filter(key => !first.includes(key))];
  const labelWidth = Math.max(21, ...fields.map(field => field.length + 1));
  const flags = new Map<string, string | true>();
  let index = 0, id = selected ?? "";
  let input: string | undefined;
  let refused = false;
  const current = () => fields[index] ?? "";
  const value = (key: string) => key === "id" ? id || undefined : flags.get(key);
  const path = (key: string) => key === "file" || key.endsWith("-file");

  function key({ action, text }: Press): "preview" | "close" | "quit" | "ignore" | undefined {
    const name = current();
    if (refused) {
      if (action !== "escape") return "ignore";
      refused = false;
    } else if (input !== undefined) {
      if (action === "escape") input = undefined;
      else if (path(name) && !input && text !== "/") { input = undefined; refused = true; }
      else if (action === "enter") {
        if (name === "id") id = input;
        else if (input || agentListFlags.includes(name)) flags.set(name, input);
        else flags.delete(name);
        input = undefined;
        index = Math.min(fields.length - 1, index + 1);
      } else if (action === "backspace") input = Array.from(input).slice(0, -1).join("");
      else if (text >= " " && !text.startsWith("\x1b")) input += text;
    } else if (action === "down") index = Math.min(fields.length - 1, index + 1);
    else if (action === "up") index = Math.max(0, index - 1);
    else if (action === "enter") {
      if (name !== "host-ref") input = "";
      else if (flags.get(name)) flags.delete(name);
      else flags.set(name, true);
    } else if (text === "x") {
      if (name === "id") id = "";
      else flags.delete(name);
    } else if (text === "p") return "preview";
    else if (action === "escape") return "close";
    else if (action === "quit") return "quit";
    return;
  }

  function rows({ rows, columns }: Size): Line[] {
    const name = current();
    if (refused) return [
      { text: "File paths must start with /. Input discarded.", style: "bold" },
      { text: "Never paste a token. Save it in an owner-only file, then use" },
      { text: `agent-core ${entry.path} <id> --bot-token-file /path/to/file` },
      { text: "Esc Back" },
    ];
    const lines: Line[] = [{ text: `${entry.path} ${selected ?? ""}   •   * marks your changes`, style: "bold" }];
    const start = Math.max(0, index - (rows - 6));
    for (const [i, field] of fields.entries()) {
      if (i < start || lines.length >= rows - 4) continue;
      const active = i === index, saved = value(field);
      let shown = saved === true ? "yes" : saved === "" ? "(empty list)" : saved ?? "";
      const editing = active ? input : undefined;
      const prefix = `${active ? ">" : " "} ${saved === undefined ? " " : "*"} ${field.padEnd(labelWidth)}`;
      const cursor = editing === undefined ? "" : "_";
      const room = Math.max(0, columns - prefix.length - cursor.length);
      if (editing !== undefined) shown = editing.slice(-room);
      if (path(field) && shown) shown = "(path hidden)";
      lines.push({ text: prefix + fit(shown, room) + cursor,
        style: active ? "selected" : undefined });
    }
    lines.push({ text: hints[name] ?? name }, { text: agentListFlags.includes(name)
      ? "Submit an empty list to clear it. Use x outside the field to omit it."
      : "Never enter token values. Use bot-token-file or host-ref." });
    const footer = input === undefined
      ? "↑↓ j/k Move  Enter Set/toggle  x Omit  p Preview  Esc Back  ? Help  q Quit"
      : "Enter Save field   Backspace Edit   Esc Discard field   Ctrl-C Cancel";
    while (lines.length < rows - 2) lines.push({ text: "" });
    return [...lines, { text: footer, style: "bold" }];
  }
  return { key, rows, get flags() { return Object.fromEntries(flags); }, id: () => id, editing: () => input !== undefined || refused };
}
