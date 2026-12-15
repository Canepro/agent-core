import type { Driver } from "../catalogue.ts";
import { Problem } from "../output.ts";
import type { Target } from "../targets.ts";

export function driver(target: Target): Driver {
  const workspace = target.settings["workspace"] ?? "";
  return {
    name: "workspace",
    team: target.team,
    workspace,
    show() {
      return Promise.reject(new Problem("BLOCKED", "Workspace targets do not expose a container status endpoint"));
    },
  };
}
