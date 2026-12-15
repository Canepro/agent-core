// The `models` CLI group (ADR 0079, "the administrator chooses the models", section 10): its catalogue entries,
// input checks and refusal advice. The wire calls and reply views are service/admin-client/model-providers.ts;
// API keys come from bearerFromStdin and never reach output, plans or errors.

import { AdminError } from "../../service/admin-client/client.ts";
import { isInt, isObj, decimalShape, modelIdShape, modelsApi, providerIdShape, providerProblems } from "../../service/admin-client/model-providers.ts";
import { containsSecretShape } from "../../service/tools/secret-shapes.ts";
import type { Context, Entry } from "./catalogue.ts";
import { Problem, unexpected, Usage } from "./output.ts";
import { adminOf, jsonFile } from "./shared.ts";

const remote = ["remote"];
const refused = "The engine refused with its fixed code, or a flag or file is not valid; nothing written";
const silent = "The engine's admin API did not answer, or answered 5xx";
const change = (states: Entry["states"]) => ({ effect: "change" as const, target: true, drivers: remote, replay: false, states, exits: [0, 1, 2, 3, 64] });

export const modelValued: readonly string[] = [
  "kind", "url", "plain-http", "api", "data-policy", "data-collection", "zdr", "models",
];

export const modelEntries: Entry[] = [
  { path: "models providers", example: "agent-core models providers --target lab", args: "", question: "Which model providers are configured, and is each key set?", effect: "read", target: true, drivers: remote, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Providers listed, every key set", ATTENTION: "No providers yet, or a provider key is missing or unreadable", BLOCKED: refused, ERROR: silent } },
  { path: "models provider-set", example: "agent-core models provider-set openai --kind openai --data-policy provider-attested --target lab", args: "<id>", question: "Add or update a model provider with its key from standard input", flags: ["kind", "url", "plain-http", "api", "data-policy", "data-collection", "zdr"], ...change(
    { OK: "Provider and sealed key saved in one change", ATTENTION: "Change held or not applied", BLOCKED: refused, ERROR: silent }) },
  { path: "models provider-remove", example: "agent-core models provider-remove openai --target lab", args: "<id>", question: "Remove a model provider, all of its routes, and its sealed key", flags: [], ...change(
    { OK: "Provider removed", ATTENTION: "Change held or not applied", BLOCKED: refused, ERROR: silent }) },
  { path: "models list", example: "agent-core models list openai --target lab", args: "<provider-id>", question: "Which models can this provider's key reach, with their labels and route status?", effect: "read", target: true, drivers: remote, flags: [], exits: [0, 1, 2, 3, 64],
    states: { OK: "Provider models listed with labels", ATTENTION: "Provider does not publish a model list, or its list is empty", BLOCKED: refused, ERROR: silent } },
  { path: "models pick", example: "agent-core models pick openai --models gpt-5.5-mini --target lab", args: "<provider-id>", question: "Select the models agents may use on a provider, previewing estimated worst-day cost", flags: ["models", "file", "clear"], ...change(
    { OK: "Selection applied", ATTENTION: "Selection partly applied or not applied; live, held and recovery lines printed", BLOCKED: refused, ERROR: silent }) },
];

const forbiddenSelection = ["provider", "url", "plainHttp", "api", "key", "apiKeyFile"];
const allowedSelection = new Set(["modelId", "class", "dailyCallCap", "dailyCapUsd", "prices", "budget", "enabled"]);
const isDec = (v: unknown): v is string => typeof v === "string" && decimalShape.test(v);

export const checkProviderId = (id: string): string => { if (!providerIdShape.test(id) || containsSecretShape(id)) throw new Usage("the provider id takes lowercase letters, digits and hyphens, at most 63, never a key"); return id; };
export const checkModelId = (id: string): string => { if (id.length > 200 || !modelIdShape.test(id) || containsSecretShape(id)) throw new Usage("model ids take letters, digits, slashes and ._:~- (at most 200), never a key"); return id; };

/** A selection file's entries, checked before any request: model fields only, never a provider address or key. */
export function checkSelectionFile(path: string): Record<string, unknown>[] {
  const raw = jsonFile(path);
  const list = Array.isArray(raw) ? raw as unknown[] : (isObj(raw) && Array.isArray(raw["models"]) && Object.keys(raw).every((k) => k === "models") ? raw["models"] as unknown[] : undefined);
  if (list === undefined) throw new Problem("BLOCKED", "Selection file must be a JSON array or { models: [...] }");
  const seen = new Set<string>();
  return list.map((item) => {
    if (!isObj(item)) throw new Problem("BLOCKED", "Each entry in selection file must be an object");
    if (forbiddenSelection.some((k) => k in item)) throw new Problem("BLOCKED", "Selection file cannot set provider, url, plainHttp, api or key fields");
    if (Object.keys(item).some((k) => !allowedSelection.has(k))) throw new Problem("BLOCKED", "Selection file entry has an unsupported field");
    const id = checkModelId(typeof item["modelId"] === "string" ? item["modelId"] : "");
    if (seen.has(id)) throw new Usage("selection file contains duplicate model ids");
    seen.add(id);
    const cls = item["class"];
    if (cls !== undefined && cls !== "priced" && cls !== "unmetered" && cls !== "local") throw new Problem("BLOCKED", `Invalid class for ${id}`);
    if (item["dailyCallCap"] !== undefined && !isInt(item["dailyCallCap"], 1)) throw new Problem("BLOCKED", `Invalid dailyCallCap for ${id}`);
    if (item["dailyCapUsd"] !== undefined && (!isDec(item["dailyCapUsd"]) || cls === "unmetered" || cls === "local")) throw new Problem("BLOCKED", `Invalid dailyCapUsd for ${id}`);
    if (item["prices"] !== undefined) {
      const p = item["prices"];
      if (cls === "unmetered" || cls === "local" || !isObj(p) || Object.keys(p).length !== 3 || !isDec(p["input"]) || !isDec(p["cachedInput"]) || !isDec(p["output"])) {
        throw new Problem("BLOCKED", `Invalid prices for ${id}: expected { input, cachedInput, output } decimal USD per 1M tokens`);
      }
    }
    if (item["budget"] !== undefined) {
      const b = item["budget"];
      const ctx = isObj(b) ? b["contextTokens"] : undefined, res = isObj(b) ? b["reservedTokens"] : undefined;
      if (!isObj(b) || Object.keys(b).length !== 2 || !isInt(ctx, 4000, 10_000_000) || !isInt(res, 1000, 10_000_000) || ctx - res < 2000) {
        throw new Problem("BLOCKED", `Invalid budget for ${id}: expected { contextTokens, reservedTokens } leaving at least 2,000 prompt tokens`);
      }
    }
    if (item["enabled"] !== undefined && typeof item["enabled"] !== "boolean") throw new Problem("BLOCKED", `Invalid enabled flag for ${id}`);
    return item;
  });
}

export function explainModel(error: unknown): never {
  if (!(error instanceof AdminError) || error.status === undefined) throw error;
  const { state, answer, evidence } = unexpected(error), hint = providerProblems[error.code];
  throw new Problem(state, `${answer}${evidence === undefined ? "" : ` (${evidence.join("; ")})`}${hint === undefined ? "" : `. ${hint}`}`);
}

/** The target's model provider calls, with any refusal explained. */
export const modelsOf = (context: Context) => adminOf(context).then(modelsApi, explainModel);
