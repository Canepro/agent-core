import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { agentSummary, type AgentView } from "../../service/admin-client/agent-state.ts";
import { catalogue } from "./catalogue.ts";
import { agentForm } from "./view/form.ts";
import { agentsView } from "./view/agents.ts";
import { fit } from "./view/text.ts";

it("separates the connector approval setting from its value while editing and after saving", () => {
  const entry = catalogue.find(item => item.path === "agents set")!;
  const form = agentForm(entry, "alpha");
  const field = () => form.rows({ columns: 50, rows: 50 }).find(line => line.text.includes("connector-workspace-approval"))?.text;
  for (let i = 0; i < entry.flags.length && !field()?.startsWith(">"); i++) form.key({ action: "down", text: "" });
  form.key({ action: "enter", text: "" });
  form.key({ action: "text", text: "conversation" });
  expect(field()).toMatch(/connector-workspace-approval +conversation_$/);
  form.key({ action: "enter", text: "" });
  expect(field()).toMatch(/connector-workspace-approval +conversation$/);
});

const inactive: AgentView[] = [
  { id: "alpha", source: "file" },
  { id: "beta", source: "page", held: "identity-taken" },
  { id: "gamma", source: "file", held: "retiring" },
  { id: "delta", source: "admin", revision: 1, token: "missing", custody: "sealed-db" },
  { id: "echo", source: "admin", revision: 2, token: "unreadable", custody: "host-ref" },
];
const mixed: AgentView[] = [
  { id: "alpha", source: "file" },
  { id: "ready", source: "file", listening: true, routeState: "available" },
  { id: "held-on", source: "page", held: "identity-taken", listening: true, routeState: "available" },
  { id: "route-off", source: "admin", revision: 1, token: "set", custody: "sealed-db", listening: true, routeState: "disabled" },
  { id: "degraded", source: "page", listening: true, routeState: "unavailable" },
  { id: "quiet", source: "admin", revision: 1, token: "set", custody: "sealed-db", listening: false, routeState: "available" },
  { id: "delta", source: "admin", revision: 1, token: "missing", custody: "sealed-db" },
  { id: "echo", source: "admin", revision: 2, token: "unreadable", custody: "host-ref" },
];
const refresh: AgentView[][] = [
  [
    { id: "first", source: "file", listening: true, routeState: "available" },
    { id: "second", source: "admin", revision: 1, token: "set", custody: "sealed-db", listening: true, routeState: "available" },
    { id: "third", source: "page", listening: false, routeState: "available" },
  ],
  [
    { id: "first", source: "file", listening: false, routeState: "available" },
    { id: "second", source: "admin", revision: 1, token: "set", custody: "sealed-db", listening: true, routeState: "available" },
    { id: "third", source: "page", listening: false, routeState: "available" },
  ],
  [
    { id: "first", source: "file", listening: false, routeState: "available" },
    { id: "second", source: "admin", revision: 1, token: "set", custody: "sealed-db", listening: false, routeState: "available" },
    { id: "third", source: "page", listening: true, routeState: "available" },
  ],
];
// A preview-only host and a sessions-ready host, each with the line the opened agent must show.
const running = { source: "admin", revision: 1, token: "set", custody: "sealed-db", listening: true, routeState: "available" } as const;
const controls: AgentView[] = [{ id: "alpha", source: "file", listening: true, routeState: "available" }];
const browsers = [
  [{ id: "preview", ...running, browser: { preview: { available: true }, sessions: { available: false, reason: "sessions-unsupported" } } },
    "browser preview available, sessions sessions-unsupported"],
  [{ id: "ready", ...running, browser: { preview: { available: true }, sessions: { available: true } } }, "browser preview available, sessions available"],
] as const;

it.each([
  ["changes", "previews and applies the CLI changes, rejects typed-ahead confirmation and keeps bot tokens off screen"],
  ["quit", "exits with only the closing line even while the engine has not answered"],
  ["mixed", "defaults to listening agents, keeps route warnings, toggles scope by ID, searches with a, and opens full details"],
  ["empty", "explains an empty active list and toggles to all inactive agents with shared advice"],
  ["refresh", "updates the active list and open details cleanly when listening states change on refresh"],
  ["refusals", "hands scripts the JSON command without opening the terminal or calling the engine"],
  ["controls", "keeps terminal sequences in malformed agent IDs and evidence off the screen"],
  ["browser", "shows a preview-only host's and a sessions-ready host's browser state on the opened agent"],
])("%s: %s", (mode) => {
  const payload = mode === "browser"
    ? browsers.map(([row, line]) => [row, agentSummary(row).join(" "), line])
    : mode === "refresh" ? refresh
      : (mode === "mixed" ? mixed : mode === "controls" ? controls : inactive).map(row => [row, agentSummary(row).join(" ")]);
  const run = spawnSync("python3", [join(import.meta.dirname, "test/agents-view.py"), process.execPath, mode], {
    input: JSON.stringify(payload),
    env: { PATH: process.env["PATH"] }, timeout: 25_000, encoding: "utf8",
  });
  expect(run.status, run.stdout || "pty driver unavailable").toBe(0);
  if (mode === "controls") {
    // The client rejects control bytes. Exercise a target ID directly at the narrow bar.
    const target = { name: "demo\x1b[", team: "sample", driver: "remote", settings: {} };
    const view = agentsView({ target, where: target.name, root: "", args: [], flags: {} });
    expect(fit(view.bar({ columns: 13, rows: 5 }), 13)).toContain(target.team);
  }
}, 29_000);
