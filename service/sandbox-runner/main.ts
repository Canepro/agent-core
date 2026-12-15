import "../console-sink.ts";
import { unlink } from "node:fs/promises";
import { writeLog } from "../log-line.ts";
import { SettingError } from "../setting-error.ts";
import { toRunnerError } from "./driver.ts";
import { BrowserProbeFailed, doctor, type Serving, startServing } from "./start.ts";

// The sandbox runner's own process (deploy/engine/compose.sandbox.yml). `--doctor` prints one
// `sandbox-runner-doctor` line (the isolation level, what the host offers, whether boxes can run and why, never a
// path or a secret) and exits 0 when ready, 1 when not. Without it the runner starts (start.ts) and serves until
// SIGTERM or SIGINT: it stops taking requests, kills and removes every running box, closes, removes its own socket,
// logs `sandbox-runner-stopped` with the signal and how many boxes it removed, and exits 0. A start that fails logs
// `sandbox-runner-error` with a fixed reason, or the setting's name, and exits 1; a failed browser probe page also
// names its step, `browser-probe`.

/** What a failed start may log: a setting's name, or one fixed runner reason and, for the browser's probe, its step. */
const failureOf = (error: unknown): Record<string, unknown> =>
  error instanceof SettingError ? { reason: "setting-invalid", settings: [...error.settings] }
    : error instanceof BrowserProbeFailed ? { reason: error.reason, step: error.step } : { reason: toRunnerError(error).reason };

function serveUntilSignal(runner: Serving): void {
  let stopping = false;
  const stop = async (signal: "SIGTERM" | "SIGINT") => {
    if (stopping) return;
    stopping = true;
    const closed = new Promise<void>((resolve) => { runner.server.close(() => { resolve(); }); });
    const removed = await runner.driver.drain();
    runner.server.closeAllConnections();
    await closed;
    if (runner.config.listen.startsWith("unix:")) await unlink(runner.config.listen.slice("unix:".length)).catch(() => undefined);
    writeLog({ event: "sandbox-runner-stopped", reason: signal === "SIGTERM" ? "sigterm" : "sigint", removed });
    // Idle keep-alive sockets to the daemon would hold the process open; every line is already written.
    process.exit(0);
  };
  process.once("SIGTERM", () => void stop("SIGTERM"));
  process.once("SIGINT", () => void stop("SIGINT"));
}

/** The doctor's exit code, or undefined while the runner serves. */
async function main(args: readonly string[]): Promise<number | undefined> {
  if (args.includes("--doctor")) {
    const report = await doctor(process.env);
    writeLog({ event: "sandbox-runner-doctor", ...report });
    return report.ready ? 0 : 1;
  }
  serveUntilSignal(await startServing(process.env));
  return undefined;
}

main(process.argv.slice(2)).then((code) => { if (code !== undefined) process.exit(code); }, (error: unknown) => {
  writeLog({ event: "sandbox-runner-error", ...failureOf(error) });
  process.exit(1);
});
