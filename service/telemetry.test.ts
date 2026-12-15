import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { disableEngineTelemetry } from "./telemetry.ts";

describe("the engine's own usage reporting and provider-data fetches", () => {
  it.each([undefined, "0", "false", ""])("are switched off whatever the environment says: %j", (value) => {
    const env: NodeJS.ProcessEnv = value === undefined ? {} : { MASTRA_TELEMETRY_DISABLED: value, MASTRA_OFFLINE: value };
    disableEngineTelemetry(env);
    expect(env["MASTRA_TELEMETRY_DISABLED"]).toBe("1");
    expect(env["MASTRA_OFFLINE"]).toBe("1");
  });

  it("is switched off in the image and before the engine is created", () => {
    const repo = join(import.meta.dirname, "..");
    expect(readFileSync(join(repo, "Dockerfile"), "utf8")).toMatch(/^ENV .*\bMASTRA_TELEMETRY_DISABLED=1\b/m);
    // The first import of the entry point, so it runs before any engine module is evaluated.
    expect(readFileSync(join(repo, "service", "main.ts"), "utf8").startsWith('import "./telemetry.ts";\n')).toBe(true);
    expect(readFileSync(join(repo, "service", "token-agent", "main.ts"), "utf8").startsWith('import "../telemetry.ts";\n')).toBe(true);
    const agent = readFileSync(join(repo, "service", "agent.ts"), "utf8");
    expect(agent.indexOf("disableEngineTelemetry();")).toBeGreaterThan(-1);
    expect(agent.indexOf("disableEngineTelemetry();")).toBeLessThan(agent.indexOf("new Agent("));
    expect(process.env["MASTRA_TELEMETRY_DISABLED"]).toBe("1");
  });
});
