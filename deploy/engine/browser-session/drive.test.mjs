// On a disposable Docker host with runsc and root dependencies installed:
// node deploy/engine/browser-session/drive.test.mjs <built image>
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Buffer } from "node:buffer";
import process from "node:process";
import { setTimeout } from "node:timers";
import { browserAnswer } from "../../../service/sandbox-runner/browser-protocol.ts";
import { refusedBrowserUrls } from "../../../service/sandbox-runner/test/refused-browser-urls.ts";
import { viewport, viewportPng } from "../../../service/sandbox-runner/protocol.ts";

const stage = mkdtempSync(join(tmpdir(), "browser-")), name = "browser-" + process.pid;
chmodSync(stage, 0o755);
const site = "http://127.0.0.1:8080/";
const paths = ["/..%2fproc/self/mountinfo", "/%2e%2e/proc/self/mountinfo", "//proc/self/mountinfo",
  "/\\..\\proc/self/mountinfo", "/missing", "http://127.0.0.2:8080/index.html", "/link", "/dir%5Cx", "/%00"];
writeFileSync(join(stage, "index.html"), String.raw`<!doctype html>
<script>document.title = innerWidth+"x"+innerHeight</script>
<input aria-label="Text"><select aria-label="Colour"><option>Red</option><option value="Blue">Ocean</option></select>
<button onclick="document.title=document.querySelector('input').value+document.querySelector('select').value; document.body.style.background='blue'">Apply</button>
<button onclick="window.open('/popup.html')">Open</button><a href="/popup.html" target="_blank">Link</a>
<button onclick="alert(1);this.textContent='Changed'">Rename</button><button onclick="this.role='link'">Role</button>
<button onclick="this.remove()">Remove</button>
<button disabled>Disabled</button><button>Twin</button><iframe srcdoc="<button>Twin</button>"></iframe>
<button onclick="const b=document.querySelector('iframe').contentDocument.querySelector('button');b.replaceWith(b.cloneNode(true))">Replace</button>
<form action="/done.html"><button>Submit</button></form>
<button onclick="history.pushState({},'', '/'+ 'p'.repeat(70000));document.title='\u0001'.repeat(11000)+'a'.repeat(300)">Long</button>
<button onclick="document.body.append(('界\u0001&quot;').repeat(30000))">Big</button>
<output></output><script>
Promise.all(${JSON.stringify(paths)}.map(async p=>{try{await fetch(p);return false}catch{return true}}))
.then(results=>document.querySelector('output').textContent=results.every(Boolean)?'blocked':'unexpected')
</script>`);
writeFileSync(join(stage, "done.html"), "<title>Done</title><h1>Submitted</h1>");
writeFileSync(join(stage, "many.html"), Array.from({ length: 300 }, (_, i) =>
  "<button>" + i + "界".repeat(100) + "</button>").join(""));
writeFileSync(join(stage, "popup.html"), "<title>wrong page</title>");
for (const change of ["navigation", "replacement"]) {
  const update = change === "navigation" ? "location.href='/next.html'" : "target.outerHTML=next";
  writeFileSync(join(stage, change + ".html"), `<button id="target" disabled>Save</button>
    <button onclick="setTimeout(()=>{${update}},500)">Arm</button>
    <script>const next = '<button onclick="document.title=1">Save</button>'</script>`);
}
writeFileSync(join(stage, "next.html"), '<button onclick="document.title=1">Save</button>');
// Simulate a ref map refreshed between snapshot and click. The new map matches the DOM, but not the card.
writeFileSync(join(stage, "map.html"), "<button>MapName</button><button>MapRole</button>");
writeFileSync(join(stage, "map.mjs"), `
  import { AgentBrowser } from "@mastra/agent-browser";
  const get = AgentBrowser.prototype.getManagerForThread;
  AgentBrowser.prototype.getManagerForThread = async function (...args) {
    AgentBrowser.prototype.getManagerForThread = get;
    const manager = await get.apply(this, args), read = manager.getRefMap.bind(manager);
    manager.getRefMap = () => {
      const map = read();
      if (!Object.values(map).some(item => item.name === "MapName")) return map;
      manager.getRefMap = read;
      return Object.fromEntries(Object.entries(map).map(([key, item]) =>
        [key, item.name === "MapName" ? { ...item, name: "Earlier" } : { ...item, role: "link" }]));
    };
    return manager;
  };`);
symlinkSync("/proc/self/mountinfo", join(stage, "link"));
const args = ["run", "--rm", "-i", "--init", "--name", name, "--network=none", ...(process.argv[3] === "container" ? [] : ["--runtime=runsc"]), "--read-only",
  "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=1000:1000", "-e", "HOME=/tmp", "--cpus=1",
  "--memory=1g", "--pids-limit=512", "--tmpfs=/tmp:rw,noexec,nosuid,nodev,mode=1777,size=256m,nr_inodes=4096",
  "--ulimit=nofile=1024:1024", "--ulimit=core=0:0", "--ulimit=fsize=268435456:268435456", "-v", stage + ":/stage:ro",
  "-v", stage + "/map.mjs:/opt/agent-browser/map.mjs:ro",
  process.argv[2], "node", "--import=/opt/agent-browser/map.mjs", "/opt/agent-browser/drive.mjs", "60", String(Math.floor(Date.now()/1000)+300)];
const child = spawn("docker", args, { stdio: ["pipe", "pipe", "ignore"] });
const exit = once(child, "exit"), lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let generation, bytes;
const check = (ok, label) => { if (!ok) throw Error(label); process.stdout.write("pass " + label + "\n"); };
async function send(tool, input = {}) {
  child.stdin.write(JSON.stringify({ tool: "browser_" + tool, ...input }) + "\n");
  const { value } = await lines.next();
  if (!value) throw Error("driver-answer-missing");
  bytes = Buffer.byteLength(value) + 1;
  const answer = browserAnswer.parse(JSON.parse(value));
  generation = answer.generation;
  return answer;
}
const read = () => send("snapshot", { interactiveOnly: false });
const click = (ref, gen = generation) => send("click", { ref, generation: gen });
try {
  // Red 10: Chromium starts only after the runner's first line, which it writes once the box is admitted.
  await new Promise(resolve => setTimeout(resolve, 3000));
  const chromium = execFileSync("docker", ["exec", name, "node", "-e", String.raw`const fs=require("fs");process.stdout.write(String(fs.readdirSync("/proc")
    .filter(p=>/^\d+$/.test(p)&&(()=>{try{return fs.readFileSync("/proc/"+p+"/cmdline","utf8").split("\0")[0].includes("chromium")}catch{return false}})()).length))`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  check(chromium === "0", "no-chromium-before-first-line");
  const open = await send("goto", { url: site + "index.html" });
  check(open.title === viewport.width + "x" + viewport.height, "first-viewport");
  for (const [tool, input] of [["evaluate", {}], ["screenshot", { path: "x" }], ["screenshot", { fullPage: false }], ["hover", {}]])
    check((await send(tool, input)).error === "gate-refused", "tool-refused");
  for (const url of refusedBrowserUrls)
    check((await send("goto", { url })).error === "page-outside-site", "url-refused");
  const listeners = execFileSync("docker", ["exec", name, "node", "--input-type=module", "-e", String.raw`
    import { readFileSync } from "node:fs";
    const ports = ["tcp","tcp6"].flatMap(f=>readFileSync("/proc/net/"+f,"utf8").split("\n")
      .map(line=>line.trim().split(/\s+/)).filter(cols=>cols[3]==="0A").map(cols=>cols[1]));
    process.stdout.write(String(ports.length));`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  check(listeners === "0", "zero-listeners");
  const { snapshot, elements } = await read();
  check(snapshot.includes("blocked") && !snapshot.includes("mountinfo"), "stage-aborts");
  const refs = Object.fromEntries(Object.entries(elements).map(([k,v]) => [v.name,k]));
  const twins = Object.keys(elements).filter(k => elements[k].name === "Twin");
  const frame = twins.find(k => k.startsWith("@f") && k.split("e")[0] !== refs.Replace.split("e")[0]);
  check(elements[frame]?.origin === null && elements[refs.Replace].origin === "http://127.0.0.1:8080", "frame-origin");
  check(twins.length === 2 && frame && !(await click(refs.Replace)).error &&
    (await click(frame)).error === "element-changed", "stale-frame");
  check((await click(refs.Disabled)).error === "action-failed", "disabled");
  const before = await send("screenshot");
  await send("type", { ref: refs.Text, text: "New", generation });
  await send("select", { ref: refs.Colour, value: "Blue", generation });
  check((await click(refs.Apply)).title === "NewBlue", "form");
  const shot = await send("screenshot");
  check(shot.generation === before.generation && shot.title === "NewBlue" && shot.png !== before.png && viewportPng(Buffer.from(shot.png,"base64")), "live-png");
  for (const key of ["Rename","Role","Remove"]) {
    check(!(await click(refs[key])).error && (await click(refs[key])).error === "element-changed", "changed-" + key);
  }
  for (const key of ["Open","Link"]) {
    const old = generation;
    await click(refs[key]);
    check((await click(refs.Apply, old)).error === "page-changed" && (await send("screenshot")).title === "NewBlue", "popup-" + key);
  }
  const previous = generation;
  check((await send("goto", { url: site+"index.html" })).generation > previous, "same-path-reload");
  const fresh = (await read()).elements;
  const find = label => Object.keys(fresh).find(k => fresh[k].name === label);
  const long = await click(find("Long"));
  check(long.cut && long.title === "a".repeat(200) && long.path.length === 1024 && bytes < 8192, "bounded-wrapper");
  const big = (await read()).elements;
  await click(Object.keys(big).find(k => big[k].name === "Big"));
  const answer = await read();
  check(answer.cut && answer.snapshot.includes("界") && bytes < 49152, "bounded-snapshot");
  const submit = Object.keys(answer.elements).find(k => answer.elements[k].name === "Submit");
  const prior = generation, done = await click(submit);
  check(!done.error && done.generation > prior && done.path === "/done.html" && (await read()).snapshot.includes("Submitted"), "form-navigation");
  await send("goto", { url: site+"many.html" });
  const many = await read(), keys = Object.keys(many.elements);
  const visible = new Set(many.snapshot.match(/@\w+/g));
  check(many.cut && bytes < 49152 && keys.length > 0 && keys.length <= 200 &&
    keys.every(k => visible.has(k) && many.elements[k].name.length <= 80), "bounded-facts");
  // While Playwright waits for the disabled control, replace it with an enabled namesake.
  for (const change of ["navigation", "replacement"]) {
    await send("goto", { url: site + change + ".html" });
    const buttons = Object.fromEntries(Object.entries((await read()).elements).map(([k,v]) => [v.name,k]));
    await click(buttons.Arm);
    const result = await click(buttons.Save);
    const stayed = result.error === (change === "navigation" ? "page-changed" : "element-changed") && (await read()).title !== "1";
    process.stdout.write((stayed ? "pass " : "failed ") + change + "\n");
    if (!stayed) process.exitCode = 1;
  }
  await send("goto", { url: site + "map.html" });
  const map = (await read()).elements;
  const byName = name => Object.keys(map).find(key => map[key].name === name);
  check(byName("Earlier") && map[byName("MapRole")].role === "link", "map-changed");
  check((await click(byName("Earlier"))).error === "element-changed" &&
    (await click(byName("MapRole"))).error === "element-changed", "map-refused");
  child.stdin.end('{"tool":"browser_close"}\n');
  check((await exit)[0] === 0, "close");
} catch (e) {
  process.stderr.write("failed " + (/^[a-zA-Z-]+$/.test(e.message) ? e.message : "driver-check") + "\n");
  process.exitCode = 1;
} finally {
  child.stdin.destroy();
  await exit;
  rmSync(stage, { recursive: true });
}
