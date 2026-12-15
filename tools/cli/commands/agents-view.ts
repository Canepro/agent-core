import { setImmediate } from "node:timers/promises";
import type { Context } from "../catalogue.ts";
import { render, Usage } from "../output.ts";
import { targetName } from "../targets.ts";
import { agentsView } from "../view/agents.ts";
import { runTerminal, terminalRefusal } from "../view/terminal.ts";
import { fit } from "../view/text.ts";

// The bot token and the admin token have different owners, so each refusal names only the one it is about.
const botAdvice = "For agents create or agents set, save the bot token in a file only you can read and pass --bot-token-file <file>, or use --host-ref.";
const adminAdvice = "Save the admin token in a file only you can read and add the target again with agent-core self targets add --token-file <file>.";

function refuse({ flags }: Context, reason: string, advice = botAdvice): never {
  const target = flags["target"];
  const suffix = typeof target === "string" && targetName.test(target) ? ` --target ${target}` : "";
  throw new Usage(`${reason}\nNext      agent-core agents list --json${suffix}\n${advice}`);
}

export function beforeTarget(context: Context) {
  if (context.flags["json"] || terminalRefusal()) refuse(context, "The agents view needs a terminal and cannot use --json.");
}

export async function run(context: Context): Promise<never> {
  if (context.target?.settings["token-file"] === "-") refuse(context, "The view needs the admin token in a file only you can read so it can use the keyboard.", adminAdvice);
  const code = await runTerminal(agentsView(context));
  if (code === "terminal-required") refuse(context, "The agents view needs a terminal.");
  if (code === 0) {
    // Let the terminal's crash handler see pending rejections without waiting for an open read.
    await setImmediate();
    if (process.exitCode) process.exit();
    const line = render({ state: "OK", answer: "Agents view closed" }, false);
    try { process.stdout.write(fit(line, Infinity) + "\n"); }
    catch { /* The terminal is gone. */ }
  }
  process.exit(code);
}
