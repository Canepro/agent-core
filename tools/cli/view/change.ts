import { catalogue, checked, type Context, nextStep } from "../catalogue.ts";
import { type Answer, confirmation, declined, type Planned, preview, unexpected, Usage } from "../output.ts";
import { answerLines, type Row } from "./draw.ts";
import { agentForm } from "./form.ts";
import type { Press } from "./keys.ts";
import type { Line, Size } from "./terminal.ts";

type Stage =
  | { kind: "form" } | { kind: "planning" } | { kind: "applying"; interrupted?: boolean }
  | { kind: "question"; plan: Planned; input: string }
  | { kind: "result"; answer: Answer; editable: boolean };

export function change(parent: Context, verb: "create" | "set" | "remove", row: Row | undefined, redraw: () => void, refresh: () => void) {
  const candidateEntry = catalogue.find(candidate => candidate.path === "agents " + verb);
  if (!candidateEntry) throw new Error("Missing command");
  const entry = candidateEntry;
  const form = agentForm(entry, verb === "create" ? undefined : row?.id);
  const prompt = confirmation(parent.where);
  let stage: Stage = { kind: "form" };
  let scroll = 0, more = false;

  function result(answer: Answer, editable = false) {
    if (answer.state !== "OK") answer = { ...answer, next: answer.next ?? nextStep(entry, answer.state) };
    stage = { kind: "result", answer, editable };
    scroll = 0;
    redraw();
  }

  function failure(error: unknown) {
    return error instanceof Usage ? { state: "BLOCKED" as const, answer: error.message } : unexpected(error, true);
  }

  async function plan() {
    // Cancellation replaces this object. A late dry run cannot revive its question.
    const waiting: Stage = { kind: "planning" };
    stage = waiting;
    const context = { ...parent, args: [form.id()], flags: { ...parent.flags, ...form.flags, apply: true } };
    redraw();
    try {
      const command = await checked(entry, context);
      if (!command.plan) throw new Error("Missing plan");
      if (stage !== waiting) return;
      const planned = await command.plan(context);
      if (stage !== waiting) return;
      if (!("apply" in planned)) { result(planned, true); return; }
      stage = { kind: "question", plan: planned, input: "" };
      scroll = 0;
      redraw();
    } catch (error) {
      if (stage === waiting) result(failure(error), true);
    }
  }

  async function apply(planned: Planned) {
    stage = { kind: "applying" };
    redraw();
    try { result(await planned.apply()); }
    catch (error) { result(failure(error)); }
    refresh();
  }

  function key(press: Press): "quit" | "close" | "ignore" | "cancel" | undefined {
    const { action, text } = press;
    // Once the write has started, an interrupt cannot cancel it. Keep the view open for its result.
    if (stage.kind === "applying") {
      if (action !== "interrupt") return "ignore";
      stage.interrupted = true;
      redraw();
      return "cancel";
    }
    if (stage.kind === "result" && action === "interrupt") return "ignore";
    if (stage.kind === "result") {
      if (action === "quit") return "quit";
      if (action === "escape" || action === "enter") {
        if (!stage.editable || verb === "remove") return "close";
        stage = { kind: "form" };
      } else if (action === "down") scroll++;
      else if (action === "up") scroll = Math.max(0, scroll - 1);
    } else if (action === "interrupt") { result(declined); return "cancel"; }
    else if (stage.kind === "form") {
      const event = form.key(press);
      if (event === "preview") void plan();
      else return event;
    } else if (action === "escape") result(declined);
    else if (stage.kind === "planning") return "ignore";
    else {
      if (action === "down" && !text) scroll++;
      else if (action === "up" && !text) scroll = Math.max(0, scroll - 1);
      else if (more) return;
      else if (action === "enter") {
        if (prompt.accepts(stage.input)) void apply(stage.plan);
        else result(declined);
      } else if (action === "backspace") stage.input = Array.from(stage.input).slice(0, -1).join("");
      else if (text >= " ") stage.input += text;
    }
    return;
  }

  function rows(size: Size): Line[] {
    if (stage.kind === "form") return form.rows(size);
    if (stage.kind === "planning") return [{ text: "Preparing preview...   Esc Cancel" }];
    if (stage.kind === "applying") return [{ text: stage.interrupted ? "Already sent. Waiting for the result..." : "Applying change..." }];
    const lines = answerLines(stage.kind === "result" ? stage.answer : preview(stage.plan, parent.where), size.columns);
    const height = size.rows - 3;
    scroll = Math.min(scroll, Math.max(0, lines.length - height));
    more = scroll + height < lines.length;
    const body = lines.slice(scroll, scroll + height);
    while (body.length < height) body.push({ text: "" });
    if (stage.kind === "question") {
      body.push({ text: more ? "↓ Read the rest of the plan before confirming" : prompt.question + stage.input + "_", style: "bold" },
        { text: "↑↓ Scroll   Type y or yes and press Enter to apply   Esc / Ctrl-C Cancel" });
    } else body.push({ text: "" }, { text: "↑↓ j/k Scroll   Enter / Esc Back   q Quit", style: "bold" });
    return body;
  }

  if (verb !== "create" && row?.readOnly) result(row.readOnly);
  else if (verb === "remove") void plan();
  return { key, rows, help: () => stage.kind === "form" && !form.editing() };
}
