import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { approvalExpiryHours, commandSettings, connectorActions, workspaceSettings } from "./config.ts";

// The workspace root's own mode (ADR 0070): a local user who can write the root could plant an agent's or a room's
// folder there as a link before first use, so start-up refuses it with the setting's name and the reason, never the path.
const relay = { TOKEN_AGENT_RELAY_UPDATE_URL: "http://relay.invalid/update", TOKEN_AGENT_RELAY_APP_ID: "relay-app-synthetic" };

it("refuses a workspace root that group or others can write, and takes one only its owner can write", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-mode-"));
  try {
    for (const mode of [0o770, 0o757]) {
      chmodSync(root, mode);
      expect(() => workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, ...relay }, 30)).toThrow(/^setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT \(writable by group or others\)$/);
    }
    for (const mode of [0o700, 0o755]) {
      chmodSync(root, mode);
      expect(workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, ...relay }, 30)?.root).toBe(root);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("shows 1500 bytes of a save on a card by default, takes another whole number from 100 to 4000, and refuses one outside it", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-preview-"));
  try {
    chmodSync(root, 0o700);
    const preview = (value?: string) => workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, ...relay, ...(value === undefined ? {} : { TOKEN_AGENT_APPROVAL_PREVIEW_BYTES: value }) }, 30)?.previewBytes;
    expect([preview(), preview("2000"), preview("100"), preview("4000")]).toEqual([1500, 2000, 100, 4000]);
    for (const value of ["99", "4001"]) expect(() => preview(value)).toThrow(/TOKEN_AGENT_APPROVAL_PREVIEW_BYTES must be a whole number from 100 to 4000/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("refuses an approval expiry longer than the memory retention, naming the setting and never its value", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-expiry-"));
  try {
    chmodSync(root, 0o700);
    // A card that outlived its paused run could be approved with nothing left to resume.
    expect(() => workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, TOKEN_AGENT_APPROVAL_EXPIRY_HOURS: "49", ...relay }, 2)).toThrow(/^setting-invalid: TOKEN_AGENT_APPROVAL_EXPIRY_HOURS \(longer than AGENT_CORE_MEMORY_RETENTION_DAYS\)$/);
    expect(workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, TOKEN_AGENT_APPROVAL_EXPIRY_HOURS: "48", ...relay }, 2)?.expiryHours).toBe(48);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("leaves commands off without TOKEN_AGENT_SANDBOX_URL, needs a workspace root and an absolute secret file, and bounds each command", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-commands-"));
  try {
    chmodSync(root, 0o700);
    const files = workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, ...relay }, 30);
    const secret = join(root, "sandbox-secret");
    writeFileSync(secret, "s".repeat(40), { mode: 0o600 });
    const set = { TOKEN_AGENT_SANDBOX_URL: "unix:/run/sandbox-runner/rpc.sock", TOKEN_AGENT_SANDBOX_SECRET_FILE: secret };
    expect([commandSettings({}, files), commandSettings({ TOKEN_AGENT_SANDBOX_URL: "" }, files)]).toEqual([undefined, undefined]);
    expect(commandSettings(set, files)).toMatchObject({ target: set.TOKEN_AGENT_SANDBOX_URL, timeoutSeconds: 30, maxOutputBytes: 65_536 });
    expect(() => commandSettings({ ...set, TOKEN_AGENT_SANDBOX_URL: "ftp://runner.invalid" }, files)).toThrow(/^setting-invalid: TOKEN_AGENT_SANDBOX_URL$/);
    expect(() => commandSettings(set, undefined)).toThrow(/needs TOKEN_AGENT_WORKSPACE_ROOT/);
    expect(() => commandSettings({ ...set, TOKEN_AGENT_SANDBOX_SECRET_FILE: "sandbox-secret" }, files)).toThrow(/^setting-invalid: TOKEN_AGENT_SANDBOX_SECRET_FILE$/);
    expect(() => commandSettings({ ...set, TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS: "301" }, files)).toThrow(/TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("defaults to offline, reads the host ceiling file and needs a runner for each online mode", () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-internet-"));
  try {
    chmodSync(root, 0o700);
    const files = workspaceSettings({ TOKEN_AGENT_WORKSPACE_ROOT: root, ...relay }, 30);
    const secret = join(root, "sandbox-secret");
    const hosts = join(root, "host-ceiling");
    writeFileSync(secret, "s".repeat(40), { mode: 0o600 });
    writeFileSync(hosts, "# synthetic\n*.Example.com\n\ndocs.example.org.\n");
    const set = { TOKEN_AGENT_SANDBOX_URL: "unix:/run/sandbox-runner/rpc.sock", TOKEN_AGENT_SANDBOX_SECRET_FILE: secret };
    expect(commandSettings(set, files)?.internet).toMatchObject({ mode: "none", hosts: undefined });
    expect(commandSettings({ ...set, TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE: hosts }, files)?.internet)
      .toMatchObject({ mode: "none", hosts: ["*.example.com", "docs.example.org"] });
    for (const mode of ["allow-list", "full"]) {
      const online = { TOKEN_AGENT_SANDBOX_INTERNET_CEILING: mode };
      expect(commandSettings({ ...set, ...online }, files)?.internet.mode).toBe(mode);
      expect(() => commandSettings(online, files)).toThrow(/^setting-invalid: TOKEN_AGENT_SANDBOX_INTERNET_CEILING$/);
    }
    expect(() => commandSettings({ ...set, TOKEN_AGENT_SANDBOX_INTERNET_CEILING: "open" }, files)).toThrow(/^setting-invalid: TOKEN_AGENT_SANDBOX_INTERNET_CEILING$/);
    expect(() => commandSettings({ TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE: hosts }, files)).toThrow(/^setting-invalid: TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE$/);
    // A bad line, a file over 64 KiB, or a link to a device or a folder is refused without an unbounded read.
    const large = join(root, "large"), device = join(root, "device"), folder = join(root, "folder");
    writeFileSync(large, "docs.example.org\n".repeat(5000));
    symlinkSync("/dev/zero", device);
    symlinkSync(root, folder);
    writeFileSync(hosts, "docs.example.org\nhttp://10.0.0.1\n");
    for (const path of [hosts, large, device, folder]) {
      expect(() => commandSettings({ ...set, TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE: path }, files)).toThrow(/^setting-invalid: TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE$/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps connector actions off unless TOKEN_AGENT_CONNECTOR_ACTIONS is true, needs the relay app for their cards, and checks the card expiry without a workspace root", () => {
  expect([connectorActions({}), connectorActions({ TOKEN_AGENT_CONNECTOR_ACTIONS: "" }), connectorActions({ TOKEN_AGENT_CONNECTOR_ACTIONS: "false" })]).toEqual([false, false, false]);
  expect(connectorActions({ TOKEN_AGENT_CONNECTOR_ACTIONS: "true", ...relay })).toBe(true);
  expect(() => connectorActions({ TOKEN_AGENT_CONNECTOR_ACTIONS: "yes", ...relay })).toThrow(/^setting-invalid: TOKEN_AGENT_CONNECTOR_ACTIONS \(must be true or false\)$/);
  expect(() => connectorActions({ TOKEN_AGENT_CONNECTOR_ACTIONS: "true" })).toThrow(/^setting-invalid: TOKEN_AGENT_CONNECTOR_ACTIONS \(needs the relay app\)$/);
  expect(approvalExpiryHours({}, 30)).toBe(24);
  expect(() => approvalExpiryHours({ TOKEN_AGENT_APPROVAL_EXPIRY_HOURS: "49" }, 2)).toThrow(/^setting-invalid: TOKEN_AGENT_APPROVAL_EXPIRY_HOURS \(longer than AGENT_CORE_MEMORY_RETENTION_DAYS\)$/);
});
