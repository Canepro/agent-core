// Lists trusted local connector setup options offline, or with live counts from a remote engine's admin API.

import { AdminError } from "../../../service/admin-client/client.ts";
import { connectorCatalogue, connectorChoice, connectorDirectory, type ConnectorChoice, type ConnectorDirectory, type ConnectorStatus } from "../../../service/admin-client/connector-catalogue.ts";
import type { Context } from "../catalogue.ts";
import { type Answer, Problem } from "../output.ts";

interface ConnectorRow {
  readonly id: string; readonly title: string; readonly group: string;
  readonly example: string; readonly setup: string; readonly command: string;
  readonly docs: string; readonly endpoint?: string;
  readonly status: "unknown" | "off" | "unavailable" | "on";
  readonly configured: number | null; readonly available: number | null;
}

type LiveState = { readonly state: "none" } | { readonly state: "old-engine" } | ConnectorDirectory;

const anonymous = (id: string) => id === "microsoft-learn" || id === "cloudflare-docs";

const setupCommand = (choice: ConnectorChoice): string => choice.endpoint === undefined
  ? `node /app/service/connectors/command.ts add --preset ${choice.id} --name <name> --url-secret file:<address> --secret file:<access-token>`
  : `node /app/service/connectors/command.ts add --preset ${choice.id} --name <name> ${anonymous(choice.id) ? "--auth none" : "--secret file:<name>"}`;

function rowOf(choice: ConnectorChoice, live: LiveState, counts: ReadonlyMap<string, ConnectorStatus>): ConnectorRow {
  const found = live.state === "on" ? counts.get(choice.id) : undefined;
  let status: ConnectorRow["status"];
  switch (live.state) {
    case "none": status = "unknown"; break;
    case "old-engine": status = "unavailable"; break;
    case "on": status = found === undefined ? "unknown" : "on"; break;
    case "off": case "unavailable": status = live.state; break;
  }
  return {
    id: choice.id, title: choice.title, group: choice.group, example: choice.example,
    setup: choice.setup, command: setupCommand(choice), docs: choice.docs,
    ...(choice.endpoint === undefined ? {} : { endpoint: choice.endpoint }),
    status, configured: found?.configured ?? null, available: found?.available ?? null,
  };
}

function statusLabel(row: ConnectorRow, oldEngine: boolean): string {
  switch (row.status) {
    case "on": return `${String(row.configured ?? 0)} configured, ${String(row.available ?? 0)} with tools available`;
    case "off": return "connectors off";
    case "unavailable": return oldEngine ? "status unavailable (older engine)" : "status unavailable";
    case "unknown": return "status unknown";
  }
}

function overviewSummary(rows: readonly ConnectorRow[], live: LiveState): string {
  switch (live.state) {
    case "none": return "status unknown. Add --target <name> to check your engine.";
    case "off": return "connectors off";
    case "unavailable": return "status unavailable";
    case "old-engine": return "status unavailable (older engine)";
    case "on": {
      const configured = rows.filter((row) => (row.configured ?? 0) > 0).length;
      const available = rows.filter((row) => (row.available ?? 0) > 0).length;
      const unknown = rows.filter((row) => row.status === "unknown").length;
      return `${String(configured)} services configured, ${String(available)} with tools available${unknown === 0 ? "" : `, ${String(unknown)} status unknown`}`;
    }
  }
}

async function readLive(context: Context): Promise<LiveState> {
  const driver = context.driver;
  if (driver === undefined) return { state: "none" };
  if (driver.admin === undefined) throw new Problem("BLOCKED", `The ${driver.name} driver cannot reach the engine's admin API`);
  const client = await driver.admin();
  let reply: { status: number; body: unknown };
  try { reply = await client.get(["connectors", "catalogue"]); }
  catch (error) {
    if (error instanceof AdminError && error.status === 404) return { state: "old-engine" };
    throw error;
  }
  const directory = connectorDirectory(reply.body);
  if (directory === undefined) throw new AdminError("reply-invalid", { status: reply.status });
  return directory;
}

export async function run(context: Context): Promise<Answer> {
  const requested = context.args[0];
  let selected: ConnectorChoice | undefined;
  if (requested !== undefined) {
    selected = connectorChoice(requested.toLowerCase());
    if (selected === undefined) return { state: "BLOCKED", answer: "Unknown connector option", evidence: [`options: ${connectorCatalogue.map((choice) => choice.id).join(", ")}`], next: "agent-core connector list" };
  }
  const live = await readLive(context);
  const counts = new Map<string, ConnectorStatus>(live.state === "on" ? live.items.map((item) => [item.id, item] as const) : []);
  const oldEngine = live.state === "old-engine";
  const state = live.state === "off" || live.state === "unavailable" || oldEngine ? "ATTENTION" : "OK";
  const onTarget = context.target === undefined ? "" : ` on ${context.where}`;

  if (selected !== undefined) {
    const row = rowOf(selected, live, counts);
    return {
      state, answer: `${row.title} (${row.id}) · ${row.group}${onTarget} · ${statusLabel(row, oldEngine)}`,
      evidence: [`example: ${row.example}`, `setup: ${row.setup}`, `shared setup (when supported): ${row.command}`,
        ...(row.endpoint === undefined ? [] : [`endpoint: ${row.endpoint}`]),
        ...(anonymous(row.id) ? [] : [
          row.id === "github"
            ? "personal setup (GitHub App): node /app/service/connectors/command.ts add --preset github --name <name> --personal --issuer https://github.com/login/oauth --client-id <id> --client-secret file:<client-secret>"
            : `personal setup (compatible issuers only): node /app/service/connectors/command.ts add --preset ${row.id} --name <name> --personal${row.endpoint === undefined ? " --url-secret file:<address>" : ""} --issuer <issuer> --client-id <id> --scopes <scopes>`,
          "The operator discovers and approves tools first. Then sign in privately in a direct message."]),
        ...(row.configured === 0 ? ["For an existing connector, check its satisfies declaration. Only declared services count."] : []),
        `docs: ${row.docs}`, "Assign approved tools and try a read with the intended account. This list makes no provider calls."],
      rows: [row],
    };
  }
  const rows = connectorCatalogue.map((choice) => rowOf(choice, live, counts));
  return { state, answer: `${String(rows.length)} connector setup options${onTarget} · ${overviewSummary(rows, live)}`, evidence: rows.map((row) => `${row.id} · ${row.title} · ${row.group} · ${statusLabel(row, false)} · ${row.example}`), rows };
}
