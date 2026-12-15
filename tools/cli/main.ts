#!/usr/bin/env node
import { agentListFlags } from "../../service/admin-client/agent-fields.ts";
import { createInterface } from "node:readline";
import { catalogue, checked, type Context, type Entry, groups, nextStep, usageOf, valued } from "./catalogue.ts";
import { bundled, root } from "./files.ts";
import { type Answer, confirmation, declined, exitCodes, payload, preview, render, shown, unexpected, Usage } from "./output.ts";
import { inImage } from "./targets.ts";

function parse(argv: string[]): { words: string[]; flags: Record<string, string | boolean | undefined> } {
  const words: string[] = [], flags: Record<string, string | boolean | undefined> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "-h") { flags["help"] = true; continue; }
    if (!token.startsWith("--")) { words.push(token); continue; }
    const [name = "", inline] = token.slice(2).split(/=(.*)/s);
    // A switch such as --apply takes no value, so --apply=false is refused rather than read as --apply.
    if (!valued.has(name)) { if (inline !== undefined) throw new Usage(`--${name} takes no value`); flags[name] = true; continue; }
    const value = inline ?? argv[(index += 1)];
    if (value === undefined || (value === "" && !agentListFlags.includes(name) && name !== "added-skills")) throw new Usage(`--${name} needs a value`);
    flags[name] = value;
  }
  return { words, flags };
}

const effectOf = (entry: Entry) => entry.interactive ? "browse and confirm changes" : entry.effect;

function help(group?: string): string {
  if (group === undefined) return ["agent-core <group> <command> — the operator CLI. Groups:", ...Object.entries(groups).map(([name, line]) => `  ${name.padEnd(11)}${line}`), "", "agent-core <group> --help lists a group's commands."].join("\n");
  return [`${group}: ${groups[group] ?? ""}`, ...catalogue.filter((entry) => entry.path.split(" ")[0] === group).map((entry) => [`  ${usageOf(entry)}`, `Example: ${entry.example}`,
    ...entry.path === group ? commandDetails(entry, groups[group]) : [`${entry.question} (${effectOf(entry)})`]].join("\n      "))].join("\n");
}

function commandDetails(entry: Entry, heading?: string): string[] {
  return [...(entry.question === heading ? [] : [entry.question]), `Effect: ${effectOf(entry)}. Drivers: ${entry.drivers.join(", ") || "none, acts on no deployment"}.`,
    ...Object.entries(entry.states).map(([state, meaning]) => `  ${state.padEnd(10)}${meaning}`), `Exit codes: ${entry.exits.join(", ")}.`];
}

async function confirm(where: string): Promise<boolean> {
  const prompt = confirmation(where);
  process.stderr.write(prompt.question);
  const lines = createInterface({ input: process.stdin });
  const answer = await new Promise<string>((done) => { lines.once("line", done); lines.once("close", () => { done(""); }); }).finally(() => { lines.close(); });
  return prompt.accepts(answer);
}

function request(argv: string[]) {
  const { words, flags } = parse(argv);
  const [first] = words;
  if (first === undefined || first === "help") { process.stdout.write(`${help(words[1] !== undefined && words[1] in groups ? words[1] : undefined)}\n`); process.exit(0); }
  const entry = [3, 2, 1].map((size) => catalogue.find((candidate) => candidate.path === words.slice(0, size).join(" "))).find((found) => found !== undefined);
  if (entry === undefined) {
    if (first in groups && (words.length === 1 || flags["help"] === true)) { process.stdout.write(`${help(first)}\n`); process.exit(0); }
    throw new Usage(`unknown command: ${words.slice(0, 3).join(" ")}`);
  }
  if (flags["help"] === true) { process.stdout.write(`${entry.path === first ? help(first) : [usageOf(entry), ...commandDetails(entry)].join("\n")}\n`); process.exit(0); }
  const context: Context = { args: words.slice(entry.path.split(" ").length), flags, where: inImage && entry.target === true ? "this service" : "this machine", get root() { return root(); } };
  return { entry, context };
}

async function execute({ entry, context }: ReturnType<typeof request>, argv: string[]): Promise<Answer> {
  const command = await checked(entry, context), { flags } = context;
  if (entry.effect !== "change") return command.run?.(context) ?? Promise.reject(new Error("no run"));
  const planned = await (command.plan?.(context) ?? Promise.reject(new Error("no plan")));
  if (!("apply" in planned)) return planned;
  const line = [...bundled ? ["node", import.meta.filename] : ["agent-core"], ...argv.filter((arg) => arg !== "--json")].map(shown).join(" ");
  if (flags["apply"] !== true) return { state: "OK", answer: `Plan only, nothing changed: ${planned.summary} on ${context.where}`, plan: planned.lines, next: entry.replay === false ? "Run the same command with --apply." : `${line} --apply` };
  process.stderr.write(`${render(preview(planned, context.where), false)}\n`);
  if (flags["yes"] !== true && !await confirm(context.where)) return { ...declined, plan: planned.lines };
  return { ...await planned.apply(), plan: planned.lines };
}

const argv = process.argv.slice(2);
let command: ReturnType<typeof request> | undefined, answer: Answer;
try {
  command = request(argv);
  answer = await execute(command, argv);
} catch (error) {
  if (error instanceof Usage) {
    process.stderr.write(`agent-core: ${error.message}\nagent-core --help lists the commands.\n`);
    process.exit(64);
  }
  answer = unexpected(error);
}
if (answer.state !== "OK") answer.next ??= nextStep(command?.entry, answer.state);
const json = command === undefined ? argv.includes("--json") : command.context.flags["json"] === true;
process.stdout.write(`${json ? payload(answer) : render(answer, process.stdout.isTTY && (process.env["NO_COLOR"] ?? "") === "")}\n`);
process.exitCode = exitCodes[answer.state];
