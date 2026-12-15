import { createHmac, randomUUID } from "node:crypto";
import type { IHttp, IHttpRequest, IRead } from "@rocket.chat/apps-engine/definition/accessors";
import { agentDetail, agentIdProblem, object } from "../../../service/admin-client/agent-views.ts";
import { agentProblem } from "../../../service/admin-client/agent-state.ts";
import { adminBodyEncodingHeader, adminSealedBodyVersion, canonicalAdminString, canonicalQuery, sealAdminBody } from "../../../service/token-agent/wire.ts";
import { settingIds } from "./relay.ts";

// One request to the engine's admin listener (ADR 0079) as the relay app, Caller Class 2: signed `v1-admin` with the
// app's admin secret for the Rocket.Chat user who acts, sent to the admin URL. Both come from the app's settings
// alone. The secret goes nowhere but into the signature: never into a log line, a notice, a view or another request.
// The answer is the engine's status and JSON body, or a fixed word when nothing was asked (`off`) or nothing came
// back (`unreachable`). What a person reads about a refusal is a fixed sentence per code (adminProblem).

const prefix = "/v1/admin";
/** The listener's origin, a scheme and host with no path, so the path the app signs is the path the engine sees. */
const originPattern = /^https?:\/\/[^/?#@\s]+\/?$/;
/** Default timeout for one engine request. A modal interaction can make several requests. */
const timeoutMs = 3_000;

export type AdminMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export interface AdminCall { method: AdminMethod; path: string; query?: Record<string, string>; body?: string; ifMatch?: string; surface?: "rc-modal"; sealBody?: boolean }
export type AdminAnswer = { status: number; body: Record<string, unknown> } | "off" | "unreachable";

/**
 * The admin URL and secret, or undefined when either is unset or one the engine would refuse: a secret of 32 to 4096
 * characters once trimmed, as the engine reads its file, and never the relay secret.
 */
async function adminSettings(read: IRead): Promise<{ origin: string; secret: string } | undefined> {
  const settings = read.getEnvironmentReader().getSettings();
  const [url, raw, relaySecret] = await Promise.all([settings.getValueById(settingIds.adminUrl), settings.getValueById(settingIds.adminSecret), settings.getValueById(settingIds.relaySecret)]) as unknown[];
  // Both trimmed, as the engine reads each from its file, so a pasted space cannot make the two look different.
  const secret = typeof raw === "string" ? raw.trim() : "";
  const relay = typeof relaySecret === "string" ? relaySecret.trim() : "";
  if (typeof url !== "string" || !originPattern.test(url) || secret.length < 32 || secret.length > 4096 || secret === relay) return undefined;
  return { origin: url.replace(/\/$/, ""), secret };
}

/** Sends one admin call signed for `actorId`, the Rocket.Chat user id of the administrator who acts. */
export async function adminRequest(read: IRead, http: IHttp, actorId: string, call: AdminCall, timeout = timeoutMs): Promise<AdminAnswer> {
  const settings = await adminSettings(read);
  if (settings === undefined) return "off";
  const search = new URLSearchParams(call.query ?? {}).toString();
  const pathname = `${prefix}${call.path}`;
  const body = call.body ?? "";
  const ifMatch = call.ifMatch ?? "";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = randomUUID();
  const query = canonicalQuery(search);
  const seal = call.sealBody === true && body !== "";
  let wireBody = body;
  if (seal) {
    const plain = Buffer.from(body, "utf8");
    try {
      wireBody = sealAdminBody(settings.secret, { method: call.method, pathname, query, ifMatch, surface: call.surface ?? "api", timestamp, nonce, actor: actorId }, plain);
    } finally {
      plain.fill(0);
    }
  }
  const canonical = canonicalAdminString({
    surface: call.surface,
    ...(seal ? { bodyEncoding: adminSealedBodyVersion } : {}),
    timestamp, nonce, actor: actorId, method: call.method, pathname, query, ifMatch, body: Buffer.from(wireBody, "utf8"),
  });
  const headers: Record<string, string> = {
    ...(call.surface === undefined ? {} : { "x-agent-core-interface": call.surface }),
    ...(seal ? { [adminBodyEncodingHeader]: adminSealedBodyVersion } : {}),
    "x-agent-core-timestamp": timestamp, "x-agent-core-nonce": nonce, "x-agent-core-actor": actorId,
    "x-agent-core-signature": `v1=${createHmac("sha256", settings.secret).update(canonical, "utf8").digest("hex")}`,
    ...(wireBody === "" ? {} : { "content-type": "application/json" }), ...(ifMatch === "" ? {} : { "if-match": ifMatch }),
  };
  const url = `${settings.origin}${pathname}${search === "" ? "" : `?${search}`}`;
  const options: IHttpRequest = { headers, timeout, ...(wireBody === "" ? {} : { content: wireBody }) };
  try {
    const response = await (call.method === "GET" ? http.get(url, options) : call.method === "POST" ? http.post(url, options)
      : call.method === "PUT" ? http.put(url, options) : call.method === "PATCH" ? http.patch(url, options) : http.del(url, options));
    const parsed: unknown = typeof response.content === "string" && response.content !== "" ? JSON.parse(response.content) : {};
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { status: response.statusCode, body: parsed as Record<string, unknown> } : "unreachable";
  } catch {
    return "unreachable";
  }
}

// The read may contain extra settings. Every field submitted by the form must
// be present, including every item in a replacement list, in the same order.
function includesPatch(saved: unknown, patch: unknown): boolean {
  if (Array.isArray(patch)) return Array.isArray(saved) && saved.length === patch.length &&
    patch.every((item, index) => includesPatch(saved[index], item));
  if (patch === null || typeof patch !== "object") return saved === patch;
  if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return false;
  return Object.entries(object(patch)).every(([key, value]) => Object.hasOwn(saved, key) && includesPatch(object(saved)[key], value));
}

/** Form-specific confirmation. Never retry a write or infer a token replacement from a revision. */
export async function agentFormRequest(read: IRead, http: IHttp, actorId: string, call: AdminCall): Promise<AdminAnswer> {
  const answer = await adminRequest(read, http, actorId, call);
  if (call.surface !== "rc-modal" || !call.body) return answer;
  if (call.method !== "PATCH" || (answer !== "unreachable" && (typeof answer === "string" || ![408, 504].includes(answer.status)))) return answer;
  const id = /^\/agents\/([^/]+)$/.exec(call.path)?.[1];
  const revision = /^"rev-(\d+)"$/.exec(call.ifMatch ?? "")?.[1];
  if (!id || agentIdProblem(id) || !revision) return answer;
  const unconfirmed = { status: 503, body: { error: "agent-save-unconfirmed" } };
  // The confirmation GET has a fixed one-second timeout. Earlier requests may already have
  // used up Rocket.Chat's five-second interaction window.
  const fresh = await adminRequest(read, http, actorId, { method: "GET", path: call.path }, 1_000);
  if (typeof fresh === "string" || fresh.status !== 200) return unconfirmed;
  try {
    const agent = agentDetail(fresh.body, id);
    const patch = object(JSON.parse(call.body));
    if (agent.source !== "admin" || agent.retiring || !agent.revision || agent.revision <= Number(revision)
      || "token" in patch || !includesPatch(fresh.body["agent"], patch)) return unconfirmed;
    // This read confirms the desired state without claiming another write or audit ID.
    return { status: 200, body: { ok: true, applied: false, change: "same", revision: agent.revision } };
  } catch { return unconfirmed; }
}

const problems: Record<string, string> = {
  off: "Admin commands are not set up here. A workspace administrator sets the admin URL and the admin secret in this app's settings, using the secret the engine's operator gives them.",
  unreachable: "The agents' engine did not answer. Try again in a moment.",
  unauthorized: "The agents' engine refused this app's admin signature. Check that the admin secret in this app's settings matches the engine's.",
  "signin-throttled": "The agents' engine refused this app's admin signature. Check that the admin secret in this app's settings matches the engine's.",
  "rate-limited": agentProblem("rate-limited"),
  "operator-token-required": agentProblem("operator-token-required"),
  "admin-role-required": agentProblem("admin-role-required"),
  "role-lookup-unavailable": agentProblem("role-lookup-unavailable"),
  "sealed-body-required": "This engine requires sealed agent forms. Ask the operator to upgrade the relay app.",
  "invalid-sealed-body": "The agents' engine could not verify the sealed request. Check that the admin secret matches on both sides.",
  "invalid-body-encoding": "The agents' engine refused the request encoding.",
  "not-found": "The agents' engine does not offer this yet.",
};

/** The sentence a person reads for an answer that is not a success, or undefined for a 2xx. Never the engine's own text. */
export function adminProblem(answer: AdminAnswer): string | undefined {
  if (typeof answer === "string") return problems[answer];
  if (answer.status >= 200 && answer.status < 300) return undefined;
  const code = answer.body["error"];
  return (typeof code === "string" && Object.hasOwn(problems, code) ? problems[code] : undefined) ?? "The agents' engine could not answer that. Try again in a moment.";
}

/** Bind agent navigation to the current administrator without putting their id or the signing key in the view. */
export async function navigationSigner(read: IRead, actorId: string): Promise<((state: string) => string) | undefined> {
  const settings = await adminSettings(read);
  if (settings === undefined) return undefined;
  return (state) => createHmac("sha256", settings.secret).update(JSON.stringify(["agent-navigation-v1", actorId, state])).digest("hex");
}
