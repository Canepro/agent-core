import type { Context } from "../catalogue.ts";
import { type Answer, type Planned, shown, Usage } from "../output.ts";
import { problems, readList, writeList } from "../targets.ts";

export function plan(context: Context): Promise<Planned | Answer> {
  const [name = ""] = context.args;
  const list = readList();
  const target = list.targets.find((entry) => entry.name === name);
  if (target === undefined) throw new Usage(`unknown target ${name}; known targets: ${list.targets.map((entry) => entry.name).join(", ") || "none"}`);
  const wrong = problems(target, context.root);
  if (wrong.length > 0) return Promise.resolve({ state: "BLOCKED", answer: `Target ${name} is not valid: ${wrong.join(", ")} missing or wrong`, next: `agent-core self targets add ${shown(name)} …` });
  if (list.default === name) return Promise.resolve({ state: "OK", answer: `${name} is already the default` });
  return Promise.resolve({
    summary: `make ${name} the default`,
    lines: [`make ${name} the default target${list.default === undefined ? "" : `, in place of ${list.default}`}`],
    apply() {
      writeList({ ...list, default: name });
      return Promise.resolve({ state: "OK", answer: `${name} is the default target` });
    },
  });
}
