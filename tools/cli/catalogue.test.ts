import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { type Command, catalogue, fileOf, groups } from "./catalogue.ts";
import type { runTerminal } from "./view/terminal.ts";

// ADR 0033's budget and catalogue rules, in lines of TypeScript excluding
// tests and test support. Raising a number takes a superseding ADR. One reviewed
// exception: the owner-requested amendment of 12 December 2026 adds the terminal
// view's part (200 a file, 900 in all) and the 3,400 total, beside the unchanged
// 2,500. It is no precedent: any other increase still needs a superseding ADR.

const dir = import.meta.dirname;
const lines = (path: string) => readFileSync(path, "utf8").split("\n").length - 1;
const source = (folder: string) => readdirSync(folder).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
const core = ["main.ts", "output.ts", "targets.ts", "catalogue.ts"];
const commandFiles = source(join(dir, "commands")).map((name) => name.replace(/\.ts$/, ""));
const driverFiles = source(join(dir, "drivers"));
// Every production file under tools/cli/, however deep; tests and test/ support are not counted.
const walk = (folder: string): string[] => readdirSync(folder).flatMap((name) => {
  const path = join(folder, name);
  if (statSync(path).isDirectory()) return name === "test" ? [] : walk(path);
  return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [relative(dir, path)] : [];
});
const all = walk(dir);

describe("the CLI catalogue and its budget", () => {
  it("pairs every command file with one entry, and every entry with a file", () => {
    expect([...commandFiles].sort()).toEqual(catalogue.map(fileOf).sort());
    expect(new Set(catalogue.map((entry) => entry.path)).size).toBe(catalogue.length);
  });

  it.each(catalogue.map((entry) => [entry.path, entry] as const))("%s has its question, effect, states and exit codes, and the code its effect needs", async (_path, entry) => {
    expect(entry.question).not.toBe("");
    expect(Object.keys(entry.states).length).toBeGreaterThan(0);
    expect(entry.exits).toContain(64);
    // Each state the entry can answer has its exit code listed; a change also exits 0 for a plan and 1 for a decline.
    const codes = { OK: 0, ATTENTION: 1, BLOCKED: 2, ERROR: 3 } as const;
    for (const state of Object.keys(entry.states) as (keyof typeof codes)[]) expect(entry.exits).toContain(codes[state]);
    if (entry.effect === "change") expect(entry.exits).toEqual(expect.arrayContaining([0, 1]));
    if (entry.interactive) {
      const endings: Record<Extract<Awaited<ReturnType<typeof runTerminal>>, number>, string> = {
        0: "quit", 3: "crash", 129: "terminal lost", 130: "SIGINT", 131: "SIGQUIT", 143: "SIGTERM",
        146: "SIGTSTP on macOS or FreeBSD", 148: "SIGTSTP on Linux",
      };
      for (const [code, reason] of Object.entries(endings)) expect(entry.exits, reason).toContain(Number(code));
    }
    const command = await import(`./commands/${fileOf(entry)}.ts`) as Command;
    expect(typeof (entry.effect === "change" ? command.plan : command.run)).toBe("function");
  });

  it("keeps the groups and the commands in each group within the budget", () => {
    // The nine groups plus self; five ship today, data among them (ADR 0033, amendment of 6 November 2026).
    expect(Object.keys(groups).filter((group) => group !== "self").length).toBeLessThanOrEqual(9);
    for (const group of Object.keys(groups)) expect(catalogue.filter((entry) => entry.path.split(" ")[0] === group).length).toBeLessThanOrEqual(6);
    for (const entry of catalogue) expect(Object.keys(groups)).toContain(entry.path.split(" ")[0]);
  });

  it("keeps the core, each driver, each command file, the view and the whole CLI within the budget", () => {
    expect(core.reduce((sum, file) => sum + lines(join(dir, file)), 0)).toBeLessThanOrEqual(400);
    for (const file of driverFiles) expect(lines(join(dir, "drivers", file)), file).toBeLessThanOrEqual(300);
    for (const file of commandFiles) expect(lines(join(dir, "commands", `${file}.ts`)), file).toBeLessThanOrEqual(120);
    // The terminal view is its own part (amendment of 12 December 2026): 200 a file, 900 in all, beside the 2,500.
    const view = all.filter((file) => file.split(sep)[0] === "view"), rest = all.filter((file) => !view.includes(file));
    for (const file of view) expect(lines(join(dir, file)), file).toBeLessThanOrEqual(200);
    expect(view.reduce((sum, file) => sum + lines(join(dir, file)), 0)).toBeLessThanOrEqual(900);
    expect(rest.reduce((sum, file) => sum + lines(join(dir, file)), 0)).toBeLessThanOrEqual(2500);
    expect(all.reduce((sum, file) => sum + lines(join(dir, file)), 0)).toBeLessThanOrEqual(3400);
  });
});
