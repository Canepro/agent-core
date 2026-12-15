// The token relay app on the target's workspace: installed, enabled, at the version this CLI packages, and configured.

import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { driverOf, relayManifest, where } from "../shared.ts";
import { readApp, relaySettings, workspace } from "../workspace.ts";

export async function run(context: Context): Promise<Answer> {
  const relay = relayManifest(context.root);
  const app = await readApp(workspace(driverOf(context).workspace), relay.id);
  const next = `agent-core app install --zip <zip> --sha256 <sha256>${where(context)}`;
  if (!app.installed) return { state: "BLOCKED", answer: `${relay.name} is not installed on ${context.where}`, evidence: [`app id ${relay.id}`], next };
  // Setting ids only, never values.
  const evidence = [`app ${app.version ?? "?"} ${app.enabled ? "enabled" : "disabled"}, ${relay.version} packaged · unset settings: ${app.unset.join(", ") || "none"}${app.invalidRouting.length > 0 ? ` · invalid routing: ${app.invalidRouting.join(", ")}` : ""}`];
  if (!app.enabled) return { state: "BLOCKED", answer: `${relay.name} is installed but disabled on ${context.where}`, evidence, next };
  const missing = relaySettings.required.filter((setting) => app.unset.includes(setting));
  if (missing.length > 0) return { state: "BLOCKED", answer: `${relay.name}'s ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} unset on ${context.where}: set ${missing.length === 1 ? "it" : "them"} on the app's settings page`, evidence };
  if (app.version !== relay.version) return { state: "ATTENTION", answer: `${relay.name} ${app.version ?? "?"} is installed, and this CLI packages ${relay.version}`, evidence, next };
  if (app.invalidRouting.length > 0) return { state: "ATTENTION", answer: `${relay.name}'s ${app.invalidRouting.join(" and ")} ${app.invalidRouting.length === 1 ? "is" : "are"} invalid on ${context.where}: slash commands fail until ${app.invalidRouting.length === 1 ? "it is" : "they are"} empty or a valid JSON map`, evidence };
  return { state: "OK", answer: `${relay.name} ${relay.version} is enabled and configured on ${context.where}`, evidence };
}
