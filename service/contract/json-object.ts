/** JSON.parse validates the grammar. Its last-key-wins result alone cannot detect duplicate members.
 * Scan only strings and object boundaries; a string followed by a colon is always a member name. */
export function parseRecord(text: string): Record<string, unknown> {
  const record: unknown = JSON.parse(text);
  if (record === null || typeof record !== "object" || Array.isArray(record)) throw new Error("expected a JSON object");
  const keys: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") keys.push(new Set());
    else if (ch === "}") keys.pop();
    else if (ch === '"') {
      const start = i;
      // Skip the entire string, including quoted braces and escaped quotes.
      while (text[++i] !== '"') if (text[i] === "\\") i++;
      const end = i + 1;
      while (" \t\r\n".includes(text[i + 1] ?? "!")) i++;
      if (text[i + 1] === ":") {
        const name = JSON.parse(text.slice(start, end)) as string;
        const current = keys.at(-1);
        if (!current || current.has(name)) throw new Error("duplicate JSON member");
        current.add(name);
      }
    }
  }
  return record as Record<string, unknown>;
}
