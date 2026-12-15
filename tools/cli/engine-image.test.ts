import { readFileSync, realpathSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

it("keeps the packaged engine import graphs outside the repository tools directory", () => {
  // service/main.ts, which loads service/token-agent/main.ts, is what the engine image runs.
  const pending = ["service/main.ts"].map(entry => resolve(root, entry));
  const visited = new Set<string>();
  const violations: string[] = [];
  for (const source of pending) {
    if (visited.has(source)) continue;
    visited.add(source);
    const content = readFileSync(source, "utf8");
    const imports = ts.preProcessFile(content, true, true).importedFiles.map(ref => ref.fileName);
    for (const ref of imports) {
      if (!ref.startsWith(".")) continue;
      const target = resolve(dirname(source), ref);
      const path = relative(root, target);
      if (path.startsWith("tools/")) {
        violations.push(`${relative(root, source)} -> ${path}`);
        continue;
      }
      pending.push(realpathSync(target));
    }
  }
  expect(violations).toEqual([]);
});
