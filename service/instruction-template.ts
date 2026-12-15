/** Parsed once at team load; conditions are validated even inside a branch that is off. */
export type InstructionPart = { kind: "text"; text: string } | { kind: "if"; condition: string[][] } | { kind: "else" | "end" };

export function parseInstructions(text: string, ceiling?: { tools: readonly string[]; skills: readonly string[] }, file = "teams/<team>/instructions.md"): InstructionPart[] {
  const parts: InstructionPart[] = [];
  const stack: { otherwise: boolean; line: number }[] = [];
  const fail = (at: number, why: string): never => { throw new Error(`${file}:${String(text.slice(0, at).split("\n").length)}: ${why}`); };
  let end = 0;
  for (const match of text.matchAll(/\{\{[\s\S]*?\}\}|\{\{|\}\}/g)) {
    parts.push({ kind: "text", text: text.slice(end, match.index) });
    const marker = match[0];
    if (marker === "{{today}}" || marker === "{{skillIds}}") parts.push({ kind: "text", text: marker });
    else if (marker === "{{else}}") {
      const frame = stack.at(-1);
      if (frame === undefined || frame.otherwise) return fail(match.index, "unexpected or repeated else");
      frame.otherwise = true;
      parts.push({ kind: "else" });
    } else if (marker === "{{/if}}") {
      if (stack.pop() === undefined) fail(match.index, "condition is not open");
      parts.push({ kind: "end" });
    } else if (/^\{\{#if [A-Za-z0-9_:!|&-]+\}\}$/.test(marker)) {
      const condition = marker.slice(6, -2).split("|").map((part) => part.split("&"));
      for (const atom of condition.flat()) {
        const id = atom.replace(/^!+/, "");
        if (["anySkills", "defaultSkills", "reduced", "readOnly", "files", "connectorActions"].includes(id)) continue;
        if (id.startsWith("tool:") && /^[a-z][a-z0-9_]*$/.test(id.slice(5))) {
          if (ceiling !== undefined && !ceiling.tools.includes(id.slice(5))) fail(match.index, "unknown tool condition");
        } else if (id.startsWith("skill:") && /^[a-z0-9][a-z0-9-]*$/.test(id.slice(6))) {
          if (ceiling !== undefined && !ceiling.skills.includes(id.slice(6))) fail(match.index, "unknown skill condition");
        } else fail(match.index, "invalid condition");
      }
      stack.push({ otherwise: false, line: match.index });
      parts.push({ kind: "if", condition });
    } else fail(match.index, "malformed instruction marker");
    end = match.index + marker.length;
  }
  if (stack.length > 0) fail(stack.at(-1)?.line ?? 0, "condition is not closed");
  parts.push({ kind: "text", text: text.slice(end) });
  return parts;
}
