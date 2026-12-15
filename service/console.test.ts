import { ConsoleLogger } from "@mastra/core/logger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { routeConsole } from "./console.ts";

// A library's console output becomes a JSON log event without its text. The
// startup test in main.test.ts covers Mastra's skill discovery end to end;
// this covers the console logger @mastra/pg's storage domains keep for
// themselves, which logs a database error as { error } (PgDB.setupSchema).

afterEach(() => { vi.restoreAllMocks(); });

describe("console routing", () => {
  it("logs a Mastra console logger error by class and code, and writes nothing to the console", () => {
    const written: unknown[][] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { written.push(args); });
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { written.push(args); });
    vi.spyOn(console, "info");
    vi.spyOn(console, "debug");
    const logs: Record<string, unknown>[] = [];
    routeConsole((line) => { logs.push(line); }, ["pinned-skill"]);

    const error = Object.assign(new Error("permission denied for database cobalt_harbor"), { name: "DatabaseError", code: "EACCES_SYNTHETIC" });
    new ConsoleLogger({ name: "STORAGE" }).error("Failed to create schema \"cobalt_harbor\"", { error });

    console.info("synthetic private message", error);
    console.debug({ upstream: "synthetic private detail" });
    expect(logs).toEqual([{ event: "console-error", errorClass: "DatabaseError", errorCode: "EACCES_SYNTHETIC" }, { event: "console-info" }, { event: "console-debug" }]);
    expect(written).toEqual([]);
  });
});
