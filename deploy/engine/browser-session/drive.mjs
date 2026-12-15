// One process, one staged site or one online session (its proxy is the last argument), one Mastra thread. Only the runner writes stdin.
import { Buffer } from "node:buffer";
import { constants, open, realpath } from "node:fs/promises";
import { extname } from "node:path";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout, clearTimeout } from "node:timers";
import { URL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const reply = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const { AgentBrowser } = await import("@mastra/agent-browser");
const { viewport, browserDriverMs } = await import("./service/sandbox-runner/protocol.ts");
const { browserAct, closeAction, siteOrigin: origin, snapshotBytes, webUrl } = await import("./service/sandbox-runner/browser-protocol.ts");
const originOf = url => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };

const types = new Map(Object.entries({
  ".html": "text/html", ".htm": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".txt": "text/plain", ".woff2": "font/woff2",
}));

function stagePath(target) {
  const raw = target.split(/[?#]/, 1)[0];
  if (!raw.startsWith("/") || /%(?:2f|5c|00)/i.test(raw)) return;
  try {
    const path = decodeURIComponent(raw);
    if (!path.includes("\\") && !path.includes("\0") && !path.includes("//") && !path.split("/").includes("..")) return path;
  } catch { return; }
}

function onSite(url) {
  return url.startsWith(origin + "/") && !/[\r\n\t]/.test(url) && !!stagePath(url.slice(origin.length))
    && URL.canParse(url) && new URL(url).origin === origin;
}

// No socket or network fallback. Only a staged regular file can satisfy a request.
async function serve(route) {
  const request = route.request(), url = request.url();
  let file;
  try {
    const path = onSite(url) && stagePath(url.slice(origin.length));
    if (!path || !["GET", "HEAD"].includes(request.method())) return route.abort();
    file = await open("/stage" + path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile() || !(await realpath("/proc/self/fd/" + file.fd)).startsWith("/stage/")) return route.abort();
    const type = types.get(extname(path).toLowerCase()) ?? "application/octet-stream";
    const text = type.startsWith("text/") || type === "application/json";
    await route.fulfill({ body: request.method() === "HEAD" ? "" : await file.readFile(), headers: { "Content-Type": text ? type + "; charset=utf-8" : type, "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; "
        + "worker-src 'none'; form-action 'self'; base-uri 'self'" } });
  } catch {
    await route.abort().catch(() => {});
  } finally {
    await file?.close();
  }
}

function clean(answer, text, limit) {
  const value = text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").slice(0, limit).toWellFormed();
  if (text !== value) answer.cut = true;
  return value;
}

const size = value => Buffer.byteLength(JSON.stringify(value));
function snapshot(answer, tree, refs, origins) {
  const limit = snapshotBytes - 2;
  function take(length) {
    answer.snapshot = tree.slice(0, length).toWellFormed();
    // A cut inside @f1e123 must not turn that reference into @f1e12.
    if (/[0-9]/.test(tree[length])) answer.snapshot = answer.snapshot.replace(/@\w*$/, "");
    answer.elements = {};
    let count = 0;
    for (const [ref] of answer.snapshot.matchAll(/@\w+/g)) {
      if (!Object.hasOwn(refs, ref.slice(1)) || answer.elements[ref]) continue;
      const info = refs[ref.slice(1)];
      if (++count > 200) { answer.cut = true; break; }
      answer.elements[ref] = { role: clean(answer, info.role, 80), name: clean(answer, info.name ?? "", 80), origin: origins[ref.match(/^@(f\d+)?/)[1] ?? ""] ?? null };
    }
    return size(answer) <= limit;
  }
  if (tree.length <= limit && take(tree.length)) return;
  answer.cut = true;
  let lo = 0, hi = Math.min(limit, tree.length);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (take(mid)) lo = mid;
    else hi = mid - 1;
  }
  take(lo);
}

// Verify Chromium loaded the session policy before giving a staged script control.
// Playwright enables downloads by default. Deny them on this exact browser context too.
async function verifyPolicy(page, online) {
  const context = page.context();
  const cdp = await context.newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  await cdp.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId: targetInfo.browserContextId, eventsEnabled: true });
  const errorPage = page.waitForEvent("framenavigated", { timeout: 5000 });
  const blocked = await page.goto("http://127.0.0.1:8081/").then(() => false, e => e.message.includes("ERR_BLOCKED_BY_ADMINISTRATOR"));
  if (!blocked) throw Error("policy");
  await errorPage;
  const probe = online ? "https://probe.invalid/" : origin + "/probe";
  await page.route(probe, route => route.fulfill({ contentType: "text/html", body: '<a download href="data:,test">test</a>' }), { times: 1 });
  await page.goto(probe);
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("a").click()]);
  if (!(await download.failure())) throw Error("download");
  await cdp.send("Page.enable");
  if (!online) await context.route("**/*", serve);
  return cdp;
}

async function run() {
  const [idle, end] = process.argv.slice(2, 4).map(Number), proxy = process.argv[4], online = proxy !== undefined;
  if (!Number.isSafeInteger(idle) || !Number.isSafeInteger(end) || idle < 30 || end * 1000 <= Date.now()) throw Error("lease");
  if (online && !/^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(proxy)) throw Error("proxy");
  const stop = () => process.exit(1);
  setTimeout(stop, end * 1000 - Date.now() + 5000);
  // The runner writes the first line only once this box is admitted: Chromium starts after it, never before.
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  let next = await lines.next();
  if (next.done) process.exit(0);
  const startup = setTimeout(stop, browserDriverMs);
  // Chromium reads its managed policy through /proc/self/cwd: offline.json here, or only online/online.json.
  process.chdir(import.meta.dirname + (online ? "/online" : ""));
  const args = online ? ["--proxy-server=http://" + proxy + ":3128", "--proxy-bypass-list=<-loopback>"] : [];
  const browser = new AgentBrowser({ executablePath: "/usr/bin/chromium", headless: true, viewport, args,
    scope: "thread", timeout: browserDriverMs - 5000, excludeTools: ["browser_evaluate"] });
  const tools = browser.getTools(), agent = { threadId: "session" };
  if ("browser_evaluate" in tools) throw Error("gate");
  const manager = await browser.getManagerForThread(agent.threadId);
  const page = manager.getPage();
  await page.setViewportSize(viewport);
  const cdp = await verifyPolicy(page, online);

  let generation = 0, elements = {};
  // Chromium announces a new window before Playwright exposes its Page. A card can arrive in between.
  cdp.on("Page.windowOpen", () => { generation++; });
  const closing = new Set();
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) { generation++; elements = {}; } });
  page.context().on("dialog", dialog => dialog.dismiss().catch(stop));
  page.context().on("page", other => {
    generation++;
    const done = other.close().then(() => closing.delete(done), stop);
    closing.add(done);
  });
  async function onePage() {
    while (closing.size) await Promise.all(closing);
    if (manager.getPage() !== page || page.context().pages().length !== 1) stop();
  }

  async function frameOrigins(refs) {
    const origins = { "": originOf(page.url()) };
    for (const ref of Object.keys(refs)) {
      const prefix = ref.match(/^(f\d+)?/)[1] ?? "";
      if (prefix in origins) continue;
      const handle = await page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 1000 }).catch(() => null);
      origins[prefix] = originOf((await handle?.ownerFrame())?.url() ?? "");
      await handle?.dispose();
    }
    return origins;
  }

  async function checkedElement(ref) {
    const info = manager.getRefMap()[ref.slice(1)];
    const locator = elements[ref] && page.locator(`aria-ref=${ref.slice(1)}`);
    if (!locator || !info || clean({}, info.role, 80) !== elements[ref].role ||
        clean({}, info.name ?? "", 80) !== elements[ref].name) return;
    const matches = await locator.and(page.getByRole(info.role, { name: info.name ?? "", exact: true })).elementHandles();
    if (matches.length === 1) return matches[0];
    await Promise.all(matches.map(handle => handle.dispose()));
  }

  async function pageInfo() {
    const title = await page.title();
    const answer = { generation, origin: originOf(page.url()) };
    answer.path = clean(answer, new URL(page.url()).pathname, 1024);
    answer.title = clean(answer, title, 200);
    return answer;
  }

  async function act({ tool, generation: expected, ...input }) {
    await onePage();
    let result;
    if (input.ref) {
      if (expected !== generation) return { generation, error: "page-changed" };
      const element = await checkedElement(input.ref).catch(() => undefined);
      try {
        if (expected !== generation) return { generation, error: "page-changed" };
        if (!element || (online && originOf((await element.ownerFrame())?.url() ?? "") !== input.origin)) return { generation, error: "element-changed" };
        // Use the same node even while waiting for it to become actionable. Never resolve the reference twice.
        const options = { timeout: browserDriverMs - 5000 };
        if (tool === "browser_click") await element.click(options);
        else if (tool === "browser_type") await element.fill(input.text, options);
        else if (tool === "browser_select") await element.selectOption("value" in input ? { value: input.value } : { label: input.label }, options);
        else return { generation, error: "gate-refused" };
        result = {};
      } catch {
        const connected = await element.evaluate(node => node.isConnected).catch(() => false);
        if (expected !== generation) return { generation, error: "page-changed" };
        if (!connected) return { generation, error: "element-changed" };
        result = { success: false };
      } finally { await element?.dispose().catch(() => {}); }
    }
    if (tool === "browser_snapshot") { generation++; elements = {}; }
    const start = generation;
    result ??= await tools[tool].execute(input, { agent });
    await onePage();
    // A form submission can replace the execution context during title(). Retry the read, never the click.
    const answer = await pageInfo().catch(async () => {
      await page.waitForLoadState("load", { timeout: 2000 });
      return pageInfo();
    });
    if (result.error || result.success === false) answer.error = "action-failed";
    // Online, the page must not move between the read and its origin (Opus N2): a read never pairs one page's text with another's origin.
    else if (online && (tool === "browser_screenshot" || tool === "browser_snapshot") && start !== generation) return { generation, error: "page-changed" };
    else if (tool === "browser_screenshot") answer.png = result.base64;
    else if (tool === "browser_snapshot") {
      const refs = manager.getRefMap(), origins = await frameOrigins(refs);
      if (start !== generation) return { generation, error: "page-changed" };
      snapshot(answer, result.snapshot, refs, origins);
      elements = answer.elements;
    }
    return answer;
  }

  clearTimeout(startup);
  const idleGuard = () => setTimeout(stop, (idle + 5) * 1000);
  let idleTimer;
  for (; !next.done; next = await lines.next()) {
    const line = next.value;
    clearTimeout(idleTimer);
    const timer = setTimeout(() => {
      reply(JSON.stringify({ generation, error: "timeout" }) + "\n", stop);
    }, browserDriverMs);
    const input = JSON.parse(line);
    if (isDeepStrictEqual(input, closeAction)) { clearTimeout(timer); break; }
    const parsed = browserAct.shape.action.safeParse(input), url = parsed.data?.url;
    const action = url === undefined || (online ? webUrl(url) === url : onSite(url)) ? parsed : { success: false };
    const answer = action.success
      ? await act(action.data).catch(() => ({ generation, title: "", path: "", error: "action-failed" }))
      : { generation, error: input?.tool === "browser_goto" && typeof input.url === "string" ? "page-outside-site" : "gate-refused" };
    clearTimeout(timer);
    reply(JSON.stringify(answer) + "\n");
    idleTimer = idleGuard();
  }
  clearTimeout(idleTimer);
  await tools.browser_close.execute({}, { agent });
  process.exit(0);
}
run().catch(() => process.exit(1));
