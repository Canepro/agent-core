import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

// The engine reaches the runner through protocol.ts and rpc-client.ts only. Walking every static and dynamic import
// from the engine's entry point and its runner client must never reach dockerode, the Kubernetes client or a runner
// module that holds either,
// nor from the custody tool (workspace/run-fence.ts), which runs alone beside the files volume and talks to no runner.

const root = resolve(import.meta.dirname, "..", "..");
const specifiers = /(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g;

function reach(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [resolve(root, entry)];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(specifiers)) {
      const spec = match[1] ?? match[2] ?? match[3] ?? "";
      if (spec.startsWith(".")) queue.push(resolve(dirname(file), spec));
      else if (!spec.startsWith("node:")) packages.add(spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0] ?? spec);
    }
  }
  return { files: new Set([...files].map((file) => relative(root, file))), packages };
}

it("keeps dockerode, the Kubernetes client and the runner's modules out of the engine's import graph", () => {
  const runnerOnly = ["docker-http.ts", "docker-spec.ts", "driver.ts", "egress-lease.ts", "egress-network.ts", "rpc.ts", "isolation.ts", "start.ts", "main.ts", "admission.ts", "k8s-http.ts", "k8s-driver.ts", "k8s-runs.ts", "k8s-spec.ts", "k8s-checks.ts", "k8s-names.ts", "k8s-pods.ts", "k8s-egress.ts", "k8s-session.ts", "session-docker.ts"]
    .map((name) => join("service", "sandbox-runner", name));
  const tool = "service/workspace/run-fence.ts";
  for (const entry of ["service/token-agent/main.ts", "service/token-agent/self-check.ts", "service/workspace/sandbox-client.ts", tool]) {
    const { files, packages } = reach(entry);
    expect(files.has(join("service", "sandbox-runner", "rpc-client.ts"))).toBe(entry !== tool);
    expect([...packages].filter((name) => name === "dockerode" || name.startsWith("docker-"))).toEqual([]);
    expect(runnerOnly.filter((name) => files.has(name))).toEqual([]);
  }
});

it("finds dockerode and the Kubernetes client from the runner's own entry point, so the walk would see them", () => {
  const { files, packages } = reach("service/sandbox-runner/main.ts");
  expect(packages.has("dockerode")).toBe(true);
  expect(files.has(join("service", "sandbox-runner", "docker-http.ts"))).toBe(true);
  expect(files.has(join("service", "sandbox-runner", "k8s-http.ts"))).toBe(true);
});
