import type Docker from "dockerode";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { admitImage } from "./admission.ts";
import { sessionFacts } from "./browser-session.ts";
import { admitBrowser } from "./browser.ts";
import { DockerodeTransport } from "./docker-http.ts";
import { egressOwnerLabel, ownerLabel, sessionOwner } from "./docker-spec.ts";
import { testConfig, testImage } from "./test/fake-docker.ts";

const inspect = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
// The real client, except that image inspects answer from `inspect`.
vi.mock("dockerode", async (original) => {
  const Real = (await original<{ default: typeof Docker }>()).default;
  return { default: class extends Real { override getImage() { return { inspect } as unknown as Docker.Image; } } };
});

it("admits ordinary image labels but refuses either runner owner label on command and browser images", async () => {
  const docker = new DockerodeTransport("/synthetic.sock");
  const config = testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: "/synthetic", SANDBOX_RUNNER_BROWSER_IMAGE: testImage });
  const labels = { "org.opencontainers.image.title": "synthetic" };
  inspect.mockResolvedValue({ Id: testImage, Config: { Labels: labels } });
  await expect(admitImage(testImage, docker)).resolves.toMatchObject({ id: testImage });
  await expect(admitBrowser(config, docker)).resolves.toMatchObject({ id: testImage });
  for (const label of [ownerLabel, sessionOwner, egressOwnerLabel]) {
    inspect.mockResolvedValue({ Id: testImage, Config: { Labels: { ...labels, [label]: "" } } });
    await expect(admitImage(testImage, docker), label).rejects.toThrow(/^image-refused: SANDBOX_RUNNER_IMAGE$/);
    await expect(admitBrowser(config, docker), label).rejects.toThrow(/^image-refused: SANDBOX_RUNNER_BROWSER_IMAGE$/);
  }
});

it.each([undefined, "0", "1"])("reports the admitted driver from image label %s", async value => {
  const docker = new DockerodeTransport("/synthetic.sock");
  vi.spyOn(docker, "listContainers").mockResolvedValue([]);
  const config = testConfig({ SANDBOX_RUNNER_WORKSPACE_ROOT: "/synthetic", SANDBOX_RUNNER_BROWSER_IMAGE: testImage });
  inspect.mockResolvedValue({ Id: testImage, Config: { Labels: { "io.rocketchat.agent-core.browser-driver": value } } });
  const image = await admitBrowser(config, docker);
  expect(await sessionFacts(config, docker, image)).toMatchObject({ browser: true, browserSessions: true, browserDriver: value === "1" });
});

it("ends a network inspect at its deadline on a daemon socket that never answers, and closes the request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stall-"));
  const sockets: Socket[] = [];
  // The server reads, so it sees the client close its end.
  const server = createServer((socket) => { sockets.push(socket.resume()); });
  await new Promise<void>((resolve) => { server.listen(join(dir, "docker.sock"), resolve); });
  const started = Date.now();
  await expect(new DockerodeTransport(join(dir, "docker.sock"), 200).inspectNetwork("synthetic")).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(2_000);
  await vi.waitFor(() => { expect(sockets.map((socket) => socket.closed)).toEqual([true]); });
  server.close();
  await rm(dir, { recursive: true });
});
