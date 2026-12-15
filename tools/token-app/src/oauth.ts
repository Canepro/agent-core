import { HttpStatusCode, type ILogger } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpoint, IApiRequest, IApiResponse } from "@rocket.chat/apps-engine/definition/api";
import { sendToEngine } from "./relay.ts";

// GET and POST /oauth-callback: where a provider sends a person back after they sign in to a personal connector
// (service/connectors/personal-signin.ts). Rocket.Chat does not tell an app endpoint who is signed in, so the page
// asks the engine whose link this is and says so, "Connect this zoho account to Rocket.Chat user @alice for Buddy?",
// with Connect and Cancel. Only Connect, a POST from this page, spends the link and hands the engine the code, with
// the person's verified email addresses for the connector's email rule. An account read that fails or comes back in
// an unexpected shape proves nothing about those addresses, so Connect then sends nothing and the link still works.
// A forwarded link shows its owner's name to whoever opens it. Every page refuses framing, sends no referrer, is never cached and escapes all text. Nothing
// here logs a state, a code or a person.

const statePattern = /^[A-Za-z0-9_-]{43}$/;
const codePattern = /^[\x21-\x7e]{1,2048}$/;

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${String(char.charCodeAt(0))};`);

/** The headers every page carries: no framing, no referrer, no cache, no sniffing, and nothing loaded from anywhere. */
const pageHeaders: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

function page(status: HttpStatusCode, title: string, body: string): IApiResponse {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px 16px;background:#f7f8fa;color:#1f2329}main{max-width:480px;margin:0 auto;background:#fff;border:1px solid #e4e7ea;border-radius:8px;padding:24px}h1{font-size:20px;margin:0 0 12px}p{margin:0 0 16px}.who{font-weight:600}form{display:flex;gap:12px}button{font:inherit;padding:8px 16px;border-radius:4px;border:1px solid #cbced1;background:#fff;cursor:pointer}button.go{background:#156ff5;border-color:#156ff5;color:#fff}</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
  return { status, headers: { ...pageHeaders }, content: html };
}

const ended = (text: string) => page(HttpStatusCode.OK, "Sign-in", `<p>${escapeHtml(text)}</p><p>You can close this page.</p>`);
const expired = () => ended("This sign-in link has expired or was already used. Ask the agent again in your direct message, or choose New link on its card.");
const unavailable = () => page(HttpStatusCode.SERVICE_UNAVAILABLE, "Sign-in", "<p>Sign-in is not available right now. Try again in a moment.</p>");

type Lookup = { userId: string; username: string; agentName: string; connector: string } | "expired" | "unavailable";
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= max;

/** Whose link this is, as the engine says; nothing is spent. */
async function lookup(read: Parameters<NonNullable<IApiEndpoint["get"]>>[2], http: Parameters<NonNullable<IApiEndpoint["get"]>>[4], state: string): Promise<Lookup> {
  const sent = await sendToEngine(read, http, { kind: "oauth-lookup", state });
  if (sent?.statusCode !== 200) return "unavailable";
  const { outcome, userId, username, agentName, connector } = sent.answer;
  if (outcome === "refused") return sent.answer["reason"] === "expired" ? "expired" : "unavailable";
  if (outcome !== "signin" || !text(userId, 64) || !text(username, 120) || !text(agentName, 128) || !text(connector, 32)) return "unavailable";
  return { userId, username, agentName, connector };
}

/**
 * The person's verified email addresses, read through the app's user.read permission: an empty list only when the
 * account was read and has none, and "unreadable" when the read failed, found no such user or an unexpected shape.
 */
async function verifiedEmails(read: Parameters<NonNullable<IApiEndpoint["get"]>>[2], userId: string): Promise<string[] | "unreadable"> {
  let user: unknown;
  try { user = await read.getUserReader().getById(userId); } catch { return "unreadable"; }
  const emails = (user as { id?: unknown; emails?: unknown } | undefined)?.emails;
  if ((user as { id?: unknown } | undefined)?.id !== userId || !Array.isArray(emails)) return "unreadable";
  const listed = emails.map((email: unknown) => (email ?? {}) as { address?: unknown; verified?: unknown });
  if (listed.some(({ address, verified }) => typeof address !== "string" || (verified !== undefined && typeof verified !== "boolean"))) return "unreadable";
  return listed.flatMap(({ address, verified }) => verified === true && typeof address === "string" && address.length >= 3 && address.length <= 254 ? [address] : []).slice(0, 20);
}

/** One string field of a query or a parsed form body, or undefined. */
const field = (source: unknown, name: string): string | undefined => {
  const value = typeof source === "object" && source !== null ? (source as Record<string, unknown>)[name] : undefined;
  return typeof value === "string" ? value : undefined;
};

/** The GET and POST /oauth-callback endpoint. */
export function oauthCallbackEndpoint(logger: () => ILogger): IApiEndpoint {
  return {
    path: "oauth-callback",
    // The provider's redirect: the confirm page, or a denial at the provider burns the link.
    async get(request: IApiRequest, _endpoint, read, _modify, http): Promise<IApiResponse> {
      const state = field(request.query, "state");
      if (state === undefined || !statePattern.test(state)) return expired();
      const code = field(request.query, "code"), iss = field(request.query, "iss");
      if (field(request.query, "error") !== undefined || code === undefined || !codePattern.test(code)) {
        await sendToEngine(read, http, { kind: "oauth-callback", state, decision: "cancel", emails: [] });
        return ended("Sign-in was cancelled. Nothing was connected.");
      }
      const found = await lookup(read, http, state);
      if (found === "expired") return expired();
      if (found === "unavailable") return unavailable();
      const hidden = (name: string, value: string | undefined) => value === undefined ? "" : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
      return page(HttpStatusCode.OK, `Connect your ${found.connector} account`,
        `<p>Connect this ${escapeHtml(found.connector)} account to Rocket.Chat user <span class="who">@${escapeHtml(found.username)}</span> for <span class="who">${escapeHtml(found.agentName)}</span>?</p>`
        + `<p>If you are not @${escapeHtml(found.username)}, choose Cancel.</p>`
        + `<form method="post">${hidden("state", state)}${hidden("code", code)}${hidden("iss", iss)}`
        + `<button class="go" type="submit" name="decision" value="connect">Connect</button><button type="submit" name="decision" value="cancel">Cancel</button></form>`);
    },
    // Connect or Cancel from the page. Rocket.Chat hands the form over parsed.
    async post(request: IApiRequest, _endpoint, read, _modify, http): Promise<IApiResponse> {
      const form: unknown = request.content;
      const state = field(form, "state"), decision = field(form, "decision"), code = field(form, "code"), iss = field(form, "iss");
      if (state === undefined || !statePattern.test(state) || (decision !== "connect" && decision !== "cancel")) return expired();
      if (decision === "cancel" || code === undefined || !codePattern.test(code)) {
        await sendToEngine(read, http, { kind: "oauth-callback", state, decision: "cancel", emails: [] });
        return ended("Cancelled. Nothing was connected.");
      }
      const found = await lookup(read, http, state);
      if (found === "expired") return expired();
      if (found === "unavailable") return unavailable();
      const emails = await verifiedEmails(read, found.userId);
      if (emails === "unreadable") {
        logger().warn("token-relay: a sign-in waits: the person's account could not be read");
        return page(HttpStatusCode.SERVICE_UNAVAILABLE, "Sign-in", `<p>Rocket.Chat did not say which email addresses @${escapeHtml(found.username)} has verified, so nothing was connected and the link still works.</p><p>Try again in a moment: go back and choose Connect.</p>`);
      }
      const sent = await sendToEngine(read, http, { kind: "oauth-callback", state, decision: "connect", code, ...(iss === undefined || iss === "" ? {} : { iss }), emails });
      const outcome = sent?.statusCode === 200 ? sent.answer["outcome"] : undefined;
      const account = sent?.answer["account"];
      if (outcome === "connected" && text(account, 254)) return ended(`Connected as ${account}. ${found.agentName} can now use your ${found.connector} account for you.`);
      const reason = sent?.answer["reason"];
      logger().warn(`token-relay: a sign-in was not saved (${typeof reason === "string" && /^[a-z-]{1,40}$/.test(reason) ? reason : "unavailable"})`);
      if (reason === "expired") return expired();
      if (reason === "email-mismatch") return ended(`Nothing was connected: the ${found.connector} account's email is not one of @${found.username}'s verified email addresses.`);
      if (reason === "no-verified-email") return ended(`Nothing was connected: @${found.username} has no verified email address in Rocket.Chat. Verify an email address in your Rocket.Chat account first, then choose New link on the card in your direct message.`);
      return ended("Nothing was connected. Try again from the card in your direct message.");
    },
  };
}
