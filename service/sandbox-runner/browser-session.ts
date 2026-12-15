import { createHash, randomBytes } from "node:crypto";
import type { z } from "zod";
import { writeLog } from "../log-line.ts";
import { browserFacts } from "./browser.ts";
import { conversationHash, type OnlinePlace, sessionOwner } from "./docker-spec.ts";
import type { AdmittedImage, RunnerConfig } from "./admission.ts";
import type { DockerTransport } from "./docker-http.ts";
import {
  browserAct, type BrowserAction, browserActionMs, browserAnswer, type BrowserAnswer, browserClose, type BrowserClose,
  browserOpen, type BrowserOpened, browserOpenMs, lineBytes, screenshotBytes, siteOrigin, siteUrl, snapshotBytes, webUrl,
} from "./browser-protocol.ts";
import { checkOnline, type Egress, type OnlineSlot } from "./egress-lease.ts";
import { browserOnlineIsolation } from "./isolation.ts";
import { BrowserError, type IsolationLevel, maxPageBytes, RunnerError } from "./protocol.ts";

// The browser session pool (ADR 0071 section 6): leases per conversation, the host and per-agent caps, replace, idle,
// lifetime, action and screenshot counts, and the check of every answer line. Where a session's box runs is its
// host's (SessionHost): Docker containers on one daemon (session-docker.ts) or Pods on Kubernetes (k8s-session.ts).

export function sessionNetwork(spec: unknown): "none" | "online" {
  try {
    const box = spec as { HostConfig?: { NetworkMode?: string }; NetworkDisabled?: boolean; NetworkingConfig?: { EndpointsConfig?: object } };
    const network = box.NetworkingConfig;
    if (box.HostConfig?.NetworkMode !== "none" || box.NetworkDisabled !== true) return "online";
    if (network === undefined) return "none";
    const endpoints = network.EndpointsConfig;
    return endpoints && Object.getPrototypeOf(endpoints) === Object.prototype && !Object.keys(endpoints).length ? "none" : "online";
  } catch { return "online"; }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw JSON.stringify(parsed.error.issues).includes("\"page-outside-site\"") ? new BrowserError("page-outside-site") : new RunnerError("runner-failed");
}

export type Open = z.infer<typeof browserOpen>;
function checkFiles(files: { path: string; data: string }[]) {
  const paths = new Set(files.map(file => file.path));
  if (paths.size !== files.length) throw new RunnerError("runner-failed");
  let bytes = 0;
  for (const { path, data } of files) {
    const parts = path.split("/");
    bytes += Buffer.byteLength(data, "base64");
    if (bytes > maxPageBytes || parts.length > 7 || path.includes("\\") || path.includes("\0") || parts.some(p => !p || p === "." || p === "..")) throw new RunnerError("runner-failed");
    if (parts.some((_, i) => i > 0 && paths.has(parts.slice(0, i).join("/")))) throw new RunnerError("runner-failed");
  }
}

export async function sessionFacts(config: RunnerConfig, docker: DockerTransport, image: AdmittedImage | undefined, sessionCleanupPending?: number, liveSessions?: string[]) {
  const facts = await browserFacts(config, docker, image);
  const boxes = await docker.listContainers(sessionOwner + "=" + config.owner).catch(() => undefined);
  const browserSessions = Boolean(boxes && facts.browser && sessionSupport(config, docker, image));
  const stoppedSessions = boxes?.filter(box => box.state === "exited" || box.state === "dead").length;
  const onlineIsolation = browserOnlineIsolation(config);
  return { ...facts, browserSessions, ...(liveSessions ? { liveSessions } : {}), ...(image?.browserDriver === undefined ? {} : { browserDriver: image.browserDriver }),
    ...(onlineIsolation === undefined ? {} : { browserOnlineIsolation: onlineIsolation }),
    ...(stoppedSessions === undefined ? {} : { stoppedSessions }),
    ...(sessionCleanupPending === undefined ? {} : { sessionCleanupPending }) };
}

export function sessionSupport(config: RunnerConfig, docker: DockerTransport, image: AdmittedImage | undefined) {
  const { browser, workspaceRoot } = config;
  if (!browser || !workspaceRoot || image?.ref !== browser.image || !docker.attachSession) return;
  return { browser, workspaceRoot, image, attach: docker.attachSession.bind(docker) };
}

/** What a session's box tells the pool while it runs: driver output, the runtime check's verdict, and its end. */
export interface SessionEvents { output: (chunk: Buffer) => void; verified: (ok: boolean) => void; ended: () => void }

/** One session's box as its host made it: the line it writes to the driver, and its removal, confirmed. */
export interface SessionBox {
  network: "none" | "online";
  write(chunk: Buffer): Promise<void>;
  /** `graceful`: the close line goes first and the box gets five seconds to exit. Throws unless the box is confirmed gone. */
  end(graceful: boolean): Promise<void>;
}

/** Everything a session needs from where its box runs (Docker containers: session-docker.ts; Kubernetes Pods: k8s-session.ts). */
export interface SessionHost<Place = OnlinePlace> {
  config: RunnerConfig;
  /** Sessions are possible here: the browser configured, its image admitted and the host's checks passed. */
  supported(): boolean;
  /** The isolation an online session runs under; throws `online-isolation` when it cannot. */
  onlineIsolation(optIn: boolean): Promise<IsolationLevel>;
  /**
   * Makes the box and starts it. `box` exists at once, so a stop during the start still removes whatever was made;
   * `started` resolves once the box is admitted to its place (online) and may take its first line.
   */
  open(plan: { sessionId: string; instance: string; conversation: string; ends: number; isolation: IsolationLevel; request: Open; slot: OnlineSlot<Place> | undefined },
    events: SessionEvents, closing: () => boolean): { box: SessionBox; started: Promise<void> };
  /** Removes boxes no lease holds, by the shared keep rule; answers how many removals failed. */
  reap(instance: string, leases: ReadonlyMap<string, { readonly ends: number; retry: boolean }>): Promise<number>;
}

class Session<Place> {
  readonly sessionId = randomBytes(16).toString("hex");
  readonly agent: string;
  ends: number;
  #slot?: OnlineSlot<Place> | undefined;
  #runtimeFailed: () => void;
  readonly ready: Promise<void>;
  readonly host: SessionHost<Place>;
  network: "none" | "online" = "online";
  ending?: Promise<void>;
  #endError?: RunnerError | BrowserError;
  #box?: SessionBox;
  #hard?: NodeJS.Timeout;
  #idle?: NodeJS.Timeout;
  #busy = false;
  #pending?: { receive: (chunk: Buffer) => void; reject: (error: Error) => void };
  #actions = 0;
  #screenshots = 0;
  #release: () => void;
  retry = false;

  constructor(host: SessionHost<Place>, instance: string, key: string, request: Open, lifetime: number, runtimeFailed: () => void, release: () => void, egress?: Egress<Place>) {
    this.host = host;
    this.agent = request.conversation.agentId;
    this.ends = Math.floor(Date.now() / 1000) + lifetime;
    this.#runtimeFailed = runtimeFailed;
    this.#release = release;
    this.ready = this.#start(instance, key, request, egress);
  }

  // ADR 0071 amendment: a URL open needs gVisor unless opted out, then enters its conversation's egress; any other open
  // passes the egress fence first. The box is a member before its first line, and the pair's lock goes only after that.
  async #start(instance: string, conversation: string, request: Open, egress?: Egress<Place>) {
    const { host } = this, browser = host.config.browser;
    if (!browser || !host.supported()) throw new BrowserError("sessions-unsupported");
    const online = "url" in request ? request : undefined;
    const isolation = online ? await host.onlineIsolation(browser.onlineIsolation === "container") : host.config.isolation;
    const slot = this.#slot = await egress?.enter(request.conversation, online);
    if (online && !slot) throw new RunnerError("internet-not-available");
    if (slot) this.ends = Math.min(this.ends, Math.floor(slot.ends / 1000));
    const { ends } = this;
    this.#hard = setTimeout(() => { void this.stop("session-time"); }, ends * 1000 - Date.now());
    if (this.ending) return;
    const { box, started } = host.open({ sessionId: this.sessionId, instance, conversation, ends, isolation, request, slot }, {
      output: (chunk) => {
        if (this.#pending && !this.ending) this.#pending.receive(chunk);
        else if (!this.ending) void this.stop("runner-failed");
      },
      verified: (ok) => { this.#verified = ok; },
      ended: () => { void this.stop(this.#verified ? "crash" : "isolation-unavailable"); },
    }, () => this.#closing());
    this.#box = box;
    await started;
    this.network = box.network;
  }

  #verified = false;
  #closing() { return this.ending !== undefined; }
  #assertActive() { if (this.#endError) throw this.#endError; }
  stop(reason: string): Promise<void> {
    if (this.ending) return this.ending;
    const failure = this.#endError = ["close", "policy", "replaced", "drain", "session-time", "idle"].includes(reason)
      ? new BrowserError("session-ended") : new RunnerError(reason === "timeout" || reason === "isolation-unavailable" ? reason : "runner-failed");
    this.ending = Promise.resolve().then(async () => {
      clearTimeout(this.#idle);
      clearTimeout(this.#hard);
      this.#pending?.reject(failure);
      await this.ready.catch(() => undefined);
      const slot = this.#slot;
      this.#slot = undefined;
      try { await this.#box?.end(reason === "close"); } finally { await slot?.finished(); }
      this.#release();
      writeLog({ event: "workspace-browser-session-ended", reason });
    }).catch(() => { this.retry = true; throw new RunnerError("cleanup-unconfirmed"); });
    void this.ending.catch(() => { writeLog({ event: "sandbox-runner-error", reason: "cleanup-unconfirmed" }); });
    if (reason === "isolation-unavailable") this.#runtimeFailed();
    return this.ending;
  }

  async act(action: BrowserAction, signal?: AbortSignal): Promise<BrowserAnswer> {
    if (this.ending) throw new BrowserError("session-ended");
    if (this.#busy) throw new RunnerError("capacity");
    if (this.#actions >= 60) { await this.stop("actions-used"); throw new BrowserError("actions-used"); }
    const screenshot = action.tool === "browser_screenshot", snapshot = action.tool === "browser_snapshot";
    if (screenshot && this.#screenshots >= 10) throw new BrowserError("screenshots-used");
    this.#busy = true;
    clearTimeout(this.#idle);
    const abort = () => { void this.stop("timeout"); };
    const timer = setTimeout(abort, this.#actions === 0 ? browserOpenMs : browserActionMs);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.ready;
      this.#assertActive();
      if (signal?.aborted || !this.#box) throw new RunnerError("timeout");
      const box = this.#box, cap = screenshot ? screenshotBytes : lineBytes;
      const buffer = Buffer.allocUnsafe(cap);
      let bytes = 0;
      const line = await new Promise<Buffer>((resolve, reject) => {
        this.#pending = { reject, receive: chunk => {
          const lf = chunk.indexOf(10);
          const n = lf < 0 ? chunk.length : lf;
          if (bytes + n <= cap) chunk.copy(buffer, bytes, 0, n);
          bytes += n;
          if (bytes > cap) {
            writeLog({ event: "sandbox-runner-browser-overflow" });
            void this.stop("runner-failed");
          } else if (lf >= 0) {
            this.#pending = undefined;
            if (lf !== chunk.length - 1) reject(new RunnerError("runner-failed"));
            else resolve(buffer.subarray(0, bytes));
          }
        } };
        this.#slot?.fence();
        this.#actions++;
        if (screenshot) this.#screenshots++;
        void box.write(Buffer.from(JSON.stringify(action) + "\n")).catch(reject);
      });
      this.#assertActive();
      if (!this.#verified) throw new RunnerError("isolation-unavailable");
      const answer = browserAnswer.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line)));
      if ("error" in answer) {
        if (answer.error === "timeout") throw new RunnerError("timeout");
        if (answer.error === "gate-refused" || answer.error === "page-outside-site") {
          writeLog({ event: "workspace-browser-protocol-mismatch" });
          throw new RunnerError("runner-failed");
        }
      } else if (screenshot !== ("png" in answer) || snapshot !== ("snapshot" in answer) || (snapshot && bytes > snapshotBytes)) throw new RunnerError("runner-failed");
      this.#idle = setTimeout(() => { void this.stop("idle"); }, (this.host.config.browser?.idle ?? 300) * 1000);
      return answer;
    } catch (error) {
      const failure = this.#endError ?? (error instanceof RunnerError || error instanceof BrowserError ? error : new RunnerError("runner-failed"));
      await this.stop(failure.reason);
      throw failure;
    } finally {
      this.#busy = false;
      this.#pending = undefined;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }
}

/** Whether a session may take an action before it is sent: its own kind of address, and a write's frame origin only online. */
function fits(network: string, action: BrowserAction) {
  const online = network !== "none";
  if (action.tool === "browser_goto") return online ? webUrl(action.url) === action.url : siteUrl(action.url);
  return !("generation" in action) || online === (action.origin !== undefined);
}

export function browserSessions<Place>(host: SessionHost<Place>, instance: string, admitted: () => boolean, runtimeFailed: () => void, egress?: Egress<Place>) {
  const leases = new Map<string, Session<Place>>(), secret = randomBytes(32);
  /** File previews in flight, by their own random key: kept by the reaper like leases, and stopped by drain. */
  const previews = new Map<string, Session<Place>>();
  const all = () => [...leases.values()];
  let failedOrphans = 0;
  const replacing = new Set<{ agent: string }>();
  const find = (request: BrowserClose) => {
    if ("agentId" in request) return all().filter(s => s.agent === request.agentId);
    const one = leases.get(conversationHash(secret, request.conversation));
    return one?.sessionId === request.sessionId ? [one] : [];
  };
  return {
    // The admission cap bounds leases, including those still opening or being removed.
    get liveSessions() { return all().filter(s => !s.ending).map(s => createHash("sha256").update(s.sessionId).digest("hex")); },
    get cleanupPending() { return failedOrphans + all().filter(s => s.retry).length; },
    async open(input: unknown, signal?: AbortSignal): Promise<BrowserOpened> {
      const request = parse(browserOpen, input), { conversation } = request;
      if ("url" in request) checkOnline(egress, request);
      else checkFiles(request.files);
      const key = conversationHash(secret, conversation), browser = host.config.browser;
      if (!browser) throw new BrowserError("sessions-unsupported");
      const previous = leases.get(key);
      if (previous) {
        const next = { agent: conversation.agentId };
        replacing.add(next);
        await previous.stop("replaced").catch((error: unknown) => { replacing.delete(next); throw error; });
        if (!replacing.delete(next)) throw new BrowserError("session-ended");
      }
      if (!admitted()) throw new RunnerError("isolation-unavailable");
      if (leases.has(key) || leases.size >= browser.sessions || all().filter(s => s.agent === conversation.agentId).length >= browser.perAgent) throw new RunnerError("capacity");
      const session = new Session(host, instance, key, request, browser.lifetime, runtimeFailed, () => { leases.delete(key); }, egress);
      leases.set(key, session);
      const answer = await session.act({ tool: "browser_goto", url: "url" in request ? request.url : siteOrigin + "/" + request.page }, signal);
      return { sessionId: session.sessionId, network: session.network, answer };
    },
    async act(input: unknown, signal?: AbortSignal) {
      const request = parse(browserAct, input), session = find(request)[0];
      if (!session) throw new BrowserError("session-ended");
      if (!fits(session.network, request.action)) throw new BrowserError("page-outside-site");
      return session.act(request.action, signal);
    },
    async close(input: unknown) {
      const request = parse(browserClose, input);
      if ("agentId" in request) for (const pending of replacing) if (pending.agent === request.agentId) replacing.delete(pending);
      const sessions = find(request), closed = sessions.filter(s => !s.ending).length;
      await Promise.all(sessions.map(s => s.stop("agentId" in request ? "policy" : "close")));
      return { closed };
    },
    drain: () => Promise.allSettled([...all(), ...previews.values()].map(s => s.stop("drain"))),
    /**
     * One file preview as a one-shot offline session (Kubernetes, where no attached render box exists): the page staged
     * as `page.<kind>`, opened, one screenshot, closed. It holds no lease of the pool, so it never replaces or counts
     * against a person's open session; its caller bounds how many run at once. Its box goes like any session's.
     */
    async preview(request: { conversation: Open["conversation"]; kind: "html" | "svg"; page: string }, signal?: AbortSignal): Promise<{ png: string }> {
      const page = `page.${request.kind}`;
      const open = parse(browserOpen, { conversation: request.conversation, page, files: [{ path: page, data: request.page }] });
      if ("url" in open) throw new RunnerError("runner-failed");
      checkFiles(open.files);
      const key = randomBytes(32).toString("hex");
      const session = new Session(host, instance, key, open, host.config.browser?.lifetime ?? 60, runtimeFailed, () => undefined, egress);
      previews.set(key, session);
      try {
        await session.act({ tool: "browser_goto", url: siteOrigin + "/" + page }, signal);
        const shot = await session.act({ tool: "browser_screenshot" }, signal);
        if (!("png" in shot)) throw new RunnerError("runner-failed");
        return { png: shot.png };
      } finally {
        await session.stop("close").catch(() => undefined);
        previews.delete(key);
      }
    },
    async reap() {
      for (const s of all()) if (s.retry) {
        s.retry = false;
        s.ending = undefined;
        await s.stop("reaped").catch(() => undefined); // stop records the failure and retains the lease.
      }
      failedOrphans = await host.reap(instance, new Map([...leases, ...previews]));
    },
  };
}
