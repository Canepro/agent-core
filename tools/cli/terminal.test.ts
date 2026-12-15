import { EventEmitter } from "node:events";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { runTerminal } from "./view/terminal.ts";
import { fit } from "./view/text.ts";

it("removes whole sequences and fits the remaining printable text into cells", () => {
  const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join("").replace("\x1b", "")
    + "\x7f\x81\x8e\x9c\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
  const cases: [string, number, string][] = [
    ["a\u200b\u200c\u200d\u2060\u2064\ufeff\u{e0020}\u00ad\u2028\u2029\u3164\ud800b", 20, "a????????????b"],
    ["a\u034f\u115f\u1160\uffa0\u180b\ufe00\ufe0d\u{e0080}\u{e0100}\u{e0fff}b", 20, "a??????????b"],
    ["♥\ufe0e♥\ufe0f1\ufe0f\u20e3", 5, "♥\ufe0e♥\ufe0f1\ufe0f\u20e3"],
    ["support\ufe0f-bot\ufe0e1\ufe0f", 20, "support?-bot?1?"],
    [controls, 80, "?".repeat(controls.length)], ["A\x1b]8;;unfinished", 24, "A"],
    ["a\x9b12;", 10, "a"], ["a\x1bMb\x1b", 10, "ab"], ["e\u0301東京", 4, "e\u0301東"],
    ["🌍ab", 3, "🌍a"], ["가界", 1, ""], ["a\x1b🟢b", 3, "ab"],
  ];
  for (const short of [false, true]) {
    const intro = (c: string) => short ? String.fromCharCode(c.charCodeAt(0) + 64) : "\x1b" + c;
    cases.push(["a" + intro("[") + "2Jb", 8, "ab"]);
    for (const end of ["\x07", "\x9c", "\x1b\\"]) {
      const osc = intro("]");
      cases.push([osc + "8;;https://example.invalid" + end + "ok" + osc + "8;;" + end, 8, "ok"],
        ["a" + osc + "52;c;Zg==" + end + "b", 8, "ab"]);
      for (const family of "PX^_") {
        cases.push(["a" + intro(family) + "body" + end + "b", 8, end === "\x07" ? "a" : "ab"]);
      }
    }
  }
  // Exact expected prefixes check the width independently of the production width table.
  for (const [input, cells, expected] of cases) expect(fit(input, cells)).toBe(expected);
  expect(fit("界e\u0301", 5, true)).toBe("界e\u0301  ");
});

it("restores once on a draw exception even if raw mode and the final write both fail", async () => {
  const crash = new TypeError("draw");
  const onError = vi.fn();
  const fail = () => { throw new Error("offline"); };
  const stop = vi.fn(fail);
  const raw = vi.fn((enabled: boolean) => { if (!enabled) fail(); });
  const write = vi.fn((bytes: string) => { if (bytes.includes("\x1b[?25h")) fail(); });
  const stdin = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: raw, resume: vi.fn(), pause: vi.fn() });
  const stdout = Object.assign(new EventEmitter(), { isTTY: true, write, columns: 80, rows: 24 });
  const host = Object.assign(new EventEmitter(), { stdin, stdout, env: { TERM: "xterm" } });
  vi.stubGlobal("process", host);
  try {
    const result = await runTerminal({
      bar: () => "sample", command: "list", rows: () => { throw crash; }, start: () => stop, key: () => undefined, onError,
    });
    host.emit("exit");
    expect(result).toBe(3);
    expect(onError.mock.calls[0]?.[0]).toBe(crash);
    expect(stop).toHaveBeenCalledOnce();
    expect(raw.mock.calls).toEqual([[true], [false]]);
    expect(write.mock.calls.filter(([line]) => line.includes("\x1b[?25h"))).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps every view file independent of engine and admin client imports", () => {
  const root = join(import.meta.dirname, "view");
  const violations: string[] = [];
  for (const path of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue;
    const source = readFileSync(join(root, path), "utf8");
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (/(^|\/)(service|admin-client)(\/|$)/.test(fileName)) violations.push(path);
    }
  }
  expect(violations).toEqual([]);
});
