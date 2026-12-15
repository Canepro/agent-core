import { classifyError } from "./failures.ts";

// Libraries write to console.warn and console.error past the disabled Mastra
// logger: Mastra's skill discovery with file paths and quotes from a SKILL.md,
// and @mastra/pg's own console logger with database errors. Their text can
// hold a path, customer text or an upstream message, so each line becomes a
// JSON log event with no text: the event, a pinned skill a skill line names,
// and the class and code of an error passed with it. The service's own log
// writes with console.log and is untouched.

type Log = (line: Record<string, unknown>) => void;

const skillPrefix = "[WorkspaceSkills]";

/** The first error among the arguments, or one passed as { error }. */
function errorIn(args: unknown[]): Error | undefined {
  for (const arg of args) {
    if (arg instanceof Error) return arg;
    const inner = (arg as { error?: unknown } | null | undefined)?.error;
    if (inner instanceof Error) return inner;
  }
  return undefined;
}

/** Routes every library console line into log for the life of the process. */
export function routeConsole(log: Log, pinnedSkills: string[]): void {
  const route = (level: "warning" | "error") => (...args: unknown[]): void => {
    const [first] = args;
    const fromSkills = typeof first === "string" && first.startsWith(skillPrefix);
    const text = fromSkills ? args.map(String).join(" ") : "";
    const skill = fromSkills ? pinnedSkills.find((name) => text.startsWith(`${skillPrefix} ${name}:`) || text.includes(`/${name}/`)) : undefined;
    const error = errorIn(args);
    log({ event: `${fromSkills ? "skill-load" : "console"}-${level}`, ...(skill === undefined ? {} : { skill }), ...(error === undefined ? {} : classifyError(error).log) });
  };
  // The SDK uses these levels for protocol diagnostics. Never inspect their arguments.
  console.info = () => { log({ event: "console-info" }); };
  console.debug = () => { log({ event: "console-debug" }); };
  console.warn = route("warning");
  console.error = route("error");
}
