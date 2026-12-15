import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("draws and restores the real terminal across keys, resize, signals and disconnect", () => {
  const run = spawnSync("python3", [join(import.meta.dirname, "test/terminal-pty.py"), process.execPath], {
    env: { PATH: process.env["PATH"], TERM: "xterm" }, timeout: 25_000, encoding: "utf8",
  });
  expect(run.status, run.stdout || "pty driver unavailable").toBe(0);
}, 29_000);
