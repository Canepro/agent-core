import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { listFile, problems, readList } from "../targets.ts";

export function run(context: Context): Promise<Answer> {
  const list = readList();
  if (list.targets.length === 0) return Promise.resolve({ state: "ATTENTION", answer: "No targets yet", evidence: [`list ${listFile()}`], next: "agent-core self targets add <name> --team <team> --driver workspace --workspace <url>" });
  const rows = list.targets.map((target) => ({ target, wrong: problems(target, context.root) }));
  const evidence = rows.map(({ target, wrong }) => `${target.name} · team ${target.team} · driver ${target.driver}${target.name === list.default ? " · default" : ""} · ${wrong.length === 0 ? "valid" : `not valid: ${wrong.join(", ")}`}`);
  const invalid = rows.filter(({ wrong }) => wrong.length > 0).length;
  const defaulted = list.targets.some((target) => target.name === list.default);
  if (invalid > 0 || !defaulted) return Promise.resolve({ state: "ATTENTION", answer: `${String(list.targets.length)} targets, ${invalid > 0 ? `${String(invalid)} not valid` : "no default"}`, evidence, next: invalid > 0 ? "agent-core self targets add <name> …" : "agent-core self targets use <name>" });
  return Promise.resolve({ state: "OK", answer: `${String(list.targets.length)} targets, default ${list.default ?? ""}`, evidence });
}
