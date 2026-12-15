import type { Context } from "../catalogue.ts";
import type { Answer, Planned } from "../output.ts";
import { drivers, problems, readList, type Target, writeList } from "../targets.ts";

export function plan(context: Context): Promise<Planned | Answer> {
  const [name = ""] = context.args;
  const flag = (key: string) => typeof context.flags[key] === "string" ? context.flags[key] : undefined;
  const driver = flag("driver") ?? "";
  const settings = Object.fromEntries(Object.keys(Object.hasOwn(drivers, driver) ? drivers[driver] ?? {} : {}).flatMap((key) => { const value = flag(key); return value === undefined ? [] : [[key, value]]; }));
  const entry: Target = { name, team: flag("team") ?? "", driver, settings };
  const wrong = problems(entry, context.root);
  if (wrong.length > 0) return Promise.resolve({ state: "BLOCKED", answer: `Target ${name} would not be valid: ${wrong.join(", ")} missing or wrong; nothing written` });
  const list = readList();
  const old = list.targets.find((target) => target.name === name);
  const first = list.targets.length === 0;
  // A hand-edited entry can hold anything as its settings, null included.
  const raw: unknown = old?.settings;
  const before = typeof raw === "object" && raw !== null ? raw as Record<string, string> : {};
  const lines = old === undefined
    ? [`add target ${name}: team ${entry.team}, driver ${driver}, settings ${Object.keys(settings).join(", ")}`]
    : [
      ...(["team", "driver"] as const).filter((key) => old[key] !== entry[key]).map((key) => `change ${key} of ${name} from ${old[key]} to ${entry[key]}`),
      ...[...new Set([...Object.keys(before), ...Object.keys(settings)])].filter((key) => before[key] !== settings[key])
        .map((key) => `${key in settings ? (key in before ? "change" : "add") : "remove"} setting ${key} of ${name}`),
    ];
  if (lines.length === 0) return Promise.resolve({ state: "OK", answer: `Target ${name} already has these values; nothing to change` });
  return Promise.resolve({
    summary: `${old === undefined ? "add" : "replace"} target ${name}`,
    lines: first ? [...lines, `make ${name} the default`] : lines,
    apply() {
      const targets = old === undefined ? [...list.targets, entry] : list.targets.map((target) => target.name === name ? entry : target);
      writeList({ ...(first ? { default: name } : list.default === undefined ? {} : { default: list.default }), targets });
      return Promise.resolve({ state: "OK", answer: `Target ${name} written${first ? " and made the default" : ""}`, next: "agent-core self targets list" });
    },
  });
}
