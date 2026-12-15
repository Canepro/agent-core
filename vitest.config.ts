import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// The tests of the service and the tools.
export default defineConfig({
  test: {
    include: ["service/**/*.test.ts", "tools/**/*.test.ts"],
    exclude: ["**/node_modules/**", ".runtime/**", ".skills/**"],
    passWithNoTests: false,
    testTimeout: 60_000,
    // Vitest's own default for a run is one worker fewer than the CPUs, which
    // on the two-CPU hosted runner is one test file at a time. This runs two
    // there and keeps Vitest's default on larger machines. Measured with the
    // --maxWorkers flag on d1561d5e, 20 November 2026, on a two-CPU test
    // machine with its own Postgres: the test step took 2,296 s one file at a
    // time and 1,134 s and 1,181 s two at a time, with the same 83 files and
    // 1,907 tests passing. Those runs included the runner's tests.
    maxWorkers: Math.max(2, availableParallelism() - 1),
  },
});
