import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The route sync's command line (routes.ts) run as an administrator runs it: every --shortcut flag reaches the
// checks, so two flags naming one override for two agents, or a name a plain object would swallow, stop it with a
// fixed code instead of printing an override map that quietly lost one. All ids are synthetic.

const agent = (agentId: string, userId: string) => ({
  agent: { agentId, userId, username: `${agentId}-bot`, ownerUserId: "owner-1", status: "active", tokenState: "present", roomScope: { mode: "channels_only", roomIds: ["chan-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" } },
  tokenFile: `/run/secrets/${agentId}`,
});

function sync(...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "token-routes-"));
  try {
    const file = join(dir, "registry.json");
    writeFileSync(file, JSON.stringify({ agents: [agent("alpha", "bot-alpha"), agent("beta", "bot-beta")] }));
    const child = spawnSync(process.execPath, ["tools/token-app/routes.ts", file, ...flags], { encoding: "utf8" });
    return { status: child.status, stdout: child.stdout, stderr: child.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the route sync's command line", () => {
  it("prints the override for one shortcut, and refuses a shortcut given for two agents or named __proto__", () => {
    const good = sync("--shortcut", "qa=alpha", "--shortcut", "qa=alpha");
    expect([good.status, JSON.parse((JSON.parse(good.stdout) as { routes_json: string }).routes_json)]).toEqual([0, { qa: "alpha" }]);
    for (const [flags, code] of [[["--shortcut", "qa=alpha", "--shortcut", "qa=beta"], "relay-route-conflict"], [["--shortcut", "__proto__=alpha"], "relay-route-invalid"]] as const) {
      const refused = sync(...flags);
      expect([refused.status, refused.stdout, refused.stderr]).toEqual([1, "", expect.stringContaining(code)]);
    }
  });
});
