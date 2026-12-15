import { describe, expect, it } from "vitest";
import { newFileBudget, textResult, textWindow } from "./files.ts";
import { redactSource } from "./source-text.ts";

// A text file's windows (textResult) count bytes of the redacted text and join to exactly that text.

describe("text windows", () => {
  // G3-OPS-09: U+FEFF is a character of the text wherever it falls, so it never shifts a window's edges.
  it("join to the whole text when it starts with U+FEFF and when a window starts on one", () => {
    for (const source of [`\uFEFF${"a".repeat(textWindow + 100)} tail`, `${"a".repeat(textWindow - 1)}\n\uFEFF ${"b".repeat(50)} tail`]) {
      const { text } = redactSource(source);
      expect(text).toBe(source);
      const budget = newFileBudget();
      const windows: string[] = [];
      for (let offset: number | undefined = 0; offset !== undefined;) {
        const result = textResult({ name: "bom.log", size: Buffer.byteLength(source) }, text, offset, budget);
        windows.push(String(result["text"]));
        offset = result["nextOffset"] as number | undefined;
      }
      expect(windows).toHaveLength(2);
      expect(windows.join("")).toBe(source);
      expect(budget.bytes).toBe(Buffer.byteLength(source));
    }
  });
});
