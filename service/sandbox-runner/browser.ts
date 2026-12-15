import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AdmittedImage, admitImage, browserImageSetting, type RunnerConfig } from "./admission.ts";
import type { DockerTransport } from "./docker-http.ts";
import type { BoxDriver, BoxPlan } from "./driver.ts";
import {
  type BrowserFacts, browserImageMaxAgeDays, maxPageBytes, maxPngBytes, type RenderRequest, type RenderResult, RunnerError, viewport, viewportPng,
} from "./protocol.ts";

// Stage (b) slice 1: an offline, read-only browser (ADR 0071 section 5). The engine sends one page's bytes; the runner
// writes them to a fresh folder of its own under the workspace root (`_browser/<24 hex>/`, which no agent id or swept
// folder can name), and the box driver runs one browser box on that conversation's lease: the browser image, the
// staged folder read-only at /stage and nothing of the workspace, no network, and every other field `assertHardened`
// checks for a command box. The command is fixed here, never from a request: headless Chromium opens the staged page
// at the viewport's size, lets its scripts run for a bounded virtual time, writes one screenshot to the box's /tmp and
// prints it. The output must be exactly one viewport PNG (protocol.ts viewportPng). The staged folder goes whatever
// happens; one a crash or a reboot left behind goes at the next start or reaper sweep once it is older than any render
// could run, the browser turned off since included. A page that never settles ends at the browser's own deadline as a timeout. There is no typing, clicking,
// navigation, download or upload: a box sees one file and ends.

/** Beyond a command's longest deadline, the grace before another process's box counts as abandoned. */
export const foreignGraceSeconds = 60;

const stageFolder = "_browser";
/**
 * Chromium's own sandbox needs user namespaces, which Docker's default seccomp profile refuses to a process without
 * CAP_SYS_ADMIN; the runner never weakens seccomp or adds a capability to allow it, so the box is the sandbox.
 */
const flags = [
  "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--disable-sync", "--disable-background-networking", "--disable-component-update", "--disable-default-apps",
  "--password-store=basic", "--force-device-scale-factor=1", `--window-size=${String(viewport.width)},${String(viewport.height)}`,
  "--virtual-time-budget=5000", "--screenshot=/tmp/shot.png",
].join(" ");
const command = (kind: RenderRequest["kind"]) => `chromium ${flags} file:///stage/page.${kind} >/dev/null 2>&1; cat /tmp/shot.png`;
const probePage = "<!doctype html><title>probe</title><p>ok</p>";

/** The browser image admitted from this host like the box image, or undefined when none is configured. */
export const admitBrowser = (config: RunnerConfig, docker: DockerTransport): Promise<AdmittedImage | undefined> =>
  config.browser === undefined ? Promise.resolve(undefined) : admitImage(config.browser.image, docker, browserImageSetting);

/** The staging parent when it is a real folder of this process under the workspace root; undefined when it is not. */
async function existingStageParent(root: string): Promise<string | undefined> {
  const parent = join(root, stageFolder);
  const info = await lstat(parent).catch(() => undefined);
  if (info?.isDirectory() !== true || info.uid !== process.getuid?.() || (await realpath(parent).catch(() => undefined)) !== parent) return undefined;
  return parent;
}

/** The staging parent, made on a render's first use. */
async function stageParent(root: string): Promise<string> {
  await mkdir(join(root, stageFolder), { mode: 0o700 }).catch(() => undefined);
  const parent = await existingStageParent(root);
  if (parent === undefined) throw new RunnerError("runner-failed");
  return parent;
}

/**
 * A browser box's whole plan, built by the driver from its own configuration and admitted image (F6). A caller names
 * only the page kind and the stage id; the mount is always `<root>/_browser/<24 hex>`, a real folder.
 */
export async function browserPlan(config: RunnerConfig, image: AdmittedImage | undefined, kind: RenderRequest["kind"], stageId: string): Promise<BoxPlan> {
  const { browser, workspaceRoot } = config;
  if (workspaceRoot === undefined || browser === undefined || image === undefined) throw new RunnerError("runner-failed");
  if (browser.image !== image.ref || !/^(?:html|svg)$/.test(kind) || !/^[0-9a-f]{24}$/.test(stageId)) throw new RunnerError("runner-failed");
  const stage = join(workspaceRoot, stageFolder, stageId);
  if ((await lstat(stage).catch(() => undefined))?.isDirectory() !== true || await realpath(stage) !== stage) throw new RunnerError("runner-failed");
  return { image, command: command(kind), cwd: "/tmp", mounts: { stage }, limits: browser.limits,
    deadlineMs: browser.timeoutSeconds * 1000, outputBytes: maxPngBytes };
}

export interface BrowserRenderer {
  /** Renders one page into one viewport PNG; `signal` aborting kills the box. Off without an admitted browser image. */
  render: (request: RenderRequest, signal?: AbortSignal) => Promise<RenderResult>;
  /** Removes staged folders no render of this process holds and older than any render could run, whether or not the
   *  browser is on now; returns how many. */
  sweep: () => Promise<number>;
}

export function browserRenderer(driver: BoxDriver, config: RunnerConfig): BrowserRenderer {
  const image = driver.browserImage;
  const active = new Set<string>();
  // Another runner process on the same root may be rendering: its folder is never older than its deadline.
  const abandonedMs = (config.timeoutSeconds + foreignGraceSeconds) * 1000;
  return {
    render: async (request, signal) => {
      const { browser, workspaceRoot } = config;
      if (image === undefined || browser === undefined || workspaceRoot === undefined) throw new RunnerError("isolation-unavailable");
      const page = Buffer.from(request.page, "base64");
      if (page.byteLength === 0 || page.byteLength > maxPageBytes) throw new RunnerError("runner-failed");
      const stageId = randomBytes(12).toString("hex");
      const stage = join(await stageParent(workspaceRoot), stageId);
      active.add(stage);
      try {
        await mkdir(stage, { mode: 0o700 });
        await writeFile(join(stage, `page.${request.kind}`), page, { mode: 0o600, flag: "wx" });
        const ran = await driver.render(request.conversation, request.kind, stageId, signal);
        if (ran.timedOut) throw new RunnerError("timeout");
        if (ran.exitCode !== 0 || ran.output.truncated || !viewportPng(ran.output.stdout)) throw new RunnerError("runner-failed");
        return { png: ran.output.stdout.toString("base64") };
      } finally {
        await rm(stage, { recursive: true, force: true });
        active.delete(stage);
      }
    },
    sweep: async () => {
      // With the browser turned off too: pages a crash left before it was turned off still go. Only a staging folder
      // that already exists is read, so a runner that never had the browser makes none.
      const parent = config.workspaceRoot === undefined ? undefined : await existingStageParent(config.workspaceRoot);
      if (parent === undefined) return 0;
      let removed = 0;
      for (const name of await readdir(parent)) {
        const stage = join(parent, name);
        if (active.has(stage)) continue;
        const info = await lstat(stage).catch(() => undefined);
        if (info === undefined || Date.now() - info.mtimeMs < abandonedMs) continue;
        await rm(stage, { recursive: true, force: true });
        removed++;
      }
      return removed;
    },
  };
}

/** One fixed page rendered before the listener opens: the image must run Chromium under every box rule. */
export async function browserProbe(renderer: BrowserRenderer): Promise<void> {
  await renderer.render({ conversation: { agentId: "sandbox-runner", roomId: "startup", threadId: "browser-probe" }, kind: "html", page: Buffer.from(probePage).toString("base64") });
}

/**
 * What the doctor says about the browser now: on only while its image is configured and still on this host as the
 * admitted id (a prune that removed it turns it off), with the image's build date and whether it is past the age at
 * which Chromium's security fixes need a rebuild.
 */
export async function browserFacts(config: RunnerConfig, docker: DockerTransport, admitted: AdmittedImage | undefined, now = Date.now()): Promise<BrowserFacts> {
  if (config.browser === undefined || admitted === undefined) return { browser: false };
  const present = await admitBrowser(config, docker).then((image) => image?.id === admitted.id, () => false);
  const built = present ? Date.parse(admitted.created ?? "") : Number.NaN;
  if (!present || !Number.isFinite(built)) return { browser: present };
  return { browser: true, browserImageBuilt: new Date(built).toISOString().slice(0, 10), browserImageOld: now - built > browserImageMaxAgeDays * 86_400_000 };
}
