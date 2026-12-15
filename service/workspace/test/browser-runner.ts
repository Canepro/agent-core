import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitImage } from "../../sandbox-runner/admission.ts";
import { browserRenderer } from "../../sandbox-runner/browser.ts";
import { sessionFacts } from "../../sandbox-runner/browser-session.ts";
import { DockerodeTransport } from "../../sandbox-runner/docker-http.ts";
import { BoxDriver } from "../../sandbox-runner/driver.ts";
import { deriveRequestKey, deriveResponseKey, type RunnerDoctor } from "../../sandbox-runner/protocol.ts";
import { createRpcServer, listenRunner, type RpcHandlers } from "../../sandbox-runner/rpc.ts";
import { rpcClient } from "../../sandbox-runner/rpc-client.ts";
import { testConfig } from "../../sandbox-runner/test/fake-docker.ts";
import { png } from "../../sandbox-runner/test/viewport.ts";
import { browserRunner } from "../browser.ts";
import { vi } from "vitest";

export const liveImage = process.env["SANDBOX_RUNNER_TEST_BROWSER_IMAGE"];
export async function signedBrowser(cleanups: (() => Promise<unknown>)[], imageId?: string, facts: Partial<RunnerDoctor> = {}) {
  const root = mkdtempSync(join(tmpdir(), "browser-rpc-")), address = "unix:" + join(root, "test.sock");
  cleanups.push(() => { rmSync(root, { recursive: true, force: true }); return Promise.resolve(); });
  const keys = { requestKey: deriveRequestKey("synthetic"), responseKey: deriveResponseKey("synthetic") };
  const page = { generation: 1, path: "/sample", title: "Site title" };
  const sessions: Required<RpcHandlers>["sessions"] = {
    open: () => Promise.resolve({ sessionId: "a".repeat(32), network: "none", answer: page }),
    // A screenshot answers with a valid viewport PNG, as the box does; every other action answers with a snapshot.
    act: (request) => Promise.resolve((request as { action?: { tool?: string } }).action?.tool === "browser_screenshot" ? { ...page, generation: 2, png: png.toString("base64") }
      : { ...page, generation: 2, snapshot: "Name @f0e1", elements: { "@f0e1": { name: "Name", role: "textbox" } } }),
    close: () => Promise.resolve({ closed: 1 }),
  };
  const handlers: RpcHandlers = { concurrency: 1, sessions, exec: () => Promise.reject(Error("unused")), render: () => Promise.resolve({ png: png.toString("base64") }),
    doctor: () => Promise.resolve({ isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "test", browser: true, ...facts }) };
  let listeners: (() => number) | undefined;
  if (imageId) {
    const isolation = process.env["SANDBOX_RUNNER_TEST_BROWSER_CONTAINER"] === "1" ? "container" : "gvisor";
    const config = testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: root, SANDBOX_RUNNER_ISOLATION: isolation, SANDBOX_RUNNER_BROWSER_IMAGE: imageId,
      SANDBOX_RUNNER_UID: String(process.getuid?.()), SANDBOX_RUNNER_GID: String(process.getgid?.()) });
    const docker = new DockerodeTransport("/var/run/docker.sock"), image = await admitImage(imageId, docker);
    const driver = new BoxDriver({ config, docker, image, browserImage: image });
    const created = vi.spyOn(docker, "createContainer");
    listeners = () => {
      const name = created.mock.calls[0]?.[0];
      if (!name) throw Error("missing-box");
      const mode = execFileSync("docker", ["inspect", "--format", "{{.Config.NetworkDisabled}} {{.HostConfig.NetworkMode}} {{.HostConfig.Runtime}}", name],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (mode.trim() !== (isolation === "gvisor" ? "true none runsc" : "true none runc")) throw Error("wrong-isolation");
      return Number(execFileSync("docker", ["exec", name, "node", "-e", String.raw`
        const count = ["tcp", "tcp6"].flatMap(f => require("node:fs").readFileSync("/proc/net/" + f, "utf8").split("\n"))
          .filter(line => line.trim().split(/\s+/)[3] === "0A").length;
        process.stdout.write(String(count));`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
    };
    cleanups.push(() => driver.drain());
    handlers.sessions = driver.sessions;
    handlers.render = browserRenderer(driver, config).render;
    handlers.doctor = async () => ({ isolation, docker: true, runsc: isolation === "gvisor", kvm: false, seccomp: true, ready: true, diagnosis: "test", ...await sessionFacts(config, docker, image, driver.sessions.cleanupPending, driver.sessions.liveSessions) });
  }
  const server = createRpcServer(keys, handlers);
  await listenRunner(server, address);
  const stop = () => server.listening ? new Promise<void>(resolve => server.close(() => { resolve(); })) : Promise.resolve();
  cleanups.push(stop);
  const client = rpcClient(address, keys, 25000, 8000000);
  const act = vi.spyOn(client.browser, "act");
  const browser = browserRunner(client, () => undefined);
  await vi.waitFor(() => { if (!browser.ready()) throw Error("browser-not-ready"); });
  return { browser, act, client, listeners, sessions, stop };
}
