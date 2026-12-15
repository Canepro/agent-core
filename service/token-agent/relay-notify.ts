import { randomUUID } from "node:crypto";
import type { Fetch } from "../tools/http.ts";
import type { RelayNotice } from "./wire.ts";

// The engine sends room destinations or a fixed outcome to the relay app
// (tools/token-app/src/notify.ts). The relay checks the person, room and bot
// again and writes the private line itself. The body is signed with the relay secret
// (service/signing.ts) and carries a nonce the relay takes once. A failure is
// logged with fixed fields only: never the person, a room name or the line.

/** The most characters an agent's name has in a notice; the relay refuses a longer one. */
export const maxAgentNameChars = 80;
const maxNotifyBytes = 16 * 1024;
const notifyTimeoutMs = 10_000;

/**
 * The relay's POST /notify: TOKEN_AGENT_RELAY_NOTIFY_URL when set, which must share the update URL's origin, else
 * the update URL with its last `/update` made `/notify`, else none (no notices are sent).
 */
export function relayNotifyUrl(updateUrl: string | undefined, override?: string): string | undefined {
  if (override !== undefined && override !== "") {
    let origin: string;
    try { origin = new URL(override).origin; } catch { throw new Error("token-agent-relay-notify-url-invalid"); }
    if (!/^https?:\/\/[^/]+\/.+/.test(override)) throw new Error("token-agent-relay-notify-url-invalid");
    if (updateUrl !== undefined && updateUrl !== "") {
      let updateOrigin: string | undefined;
      try { updateOrigin = new URL(updateUrl).origin; } catch { updateOrigin = undefined; }
      if (updateOrigin !== origin) throw new Error("token-agent-relay-notify-url-invalid");
    }
    return override;
  }
  if (updateUrl?.endsWith("/update") === true) return `${updateUrl.slice(0, -"/update".length)}/notify`;
  return undefined;
}

/** C0 controls, DEL, C1 controls and the line and paragraph separators. */
const isControl = (char: string): boolean => {
  const code = char.codePointAt(0) ?? 0;
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
};

function clean(raw: string): string {
  let text = Array.from(raw).filter((char) => !isControl(char) && char !== "[" && char !== "]" && char !== "`").join("");
  // Removing one link marker can join the characters around it into another, so repeat until none is left.
  while (text.includes("://")) text = text.replaceAll("://", " ");
  text = text.replace(/\s+/g, " ").trim();
  return Array.from(text).slice(0, maxAgentNameChars).join("").trim();
}

/** The agent's name as a notice may show it: no control characters, brackets, backticks or link markers, at most 80 characters; `fallback` when nothing is left. */
export function sanitizeAgentName(raw: string | undefined, fallback: string): string {
  const name = clean(raw ?? "");
  return name !== "" ? name : clean(fallback);
}

export type RelayNotify = (notice: RelayNotice, signal: AbortSignal) => Promise<void>;

/** Posts signed notices for one agent to the relay's POST /notify; a refusal or failure is logged and never thrown. */
export function relayNotifier(options: { url: string; agentId: string; botUserId: string; sign(body: string): Record<string, string>; fetch: Fetch; log: (line: Record<string, unknown>) => void }): RelayNotify {
  if (!/^https?:\/\/[^/]+\/.+/.test(options.url)) throw new Error("token-agent-relay-notify-url-invalid");
  const { agentId, botUserId, log } = options;
  return async (notice, signal) => {
    const { roomId, userId } = notice;
    const fields = "hint" in notice
      ? { agentName: notice.hint.agentName, roomIds: notice.hint.roomIds, dmAllowed: notice.hint.dmAllowed, ...(notice.hint.notJoined === true ? { notJoined: true } : {}) }
      : notice.reason === "room-removed"
        ? { reason: notice.reason, agentName: notice.agentName, ...(notice.threadId === undefined ? {} : { threadId: notice.threadId }) }
        : { reason: notice.reason, threadId: notice.threadId };
    const body = JSON.stringify({ nonce: randomUUID(), agentId, botUserId, roomId, userId, ...fields });
    if (Buffer.byteLength(body) > maxNotifyBytes) { log({ event: "token-agent-notify-failed", agentId, roomId, status: 413 }); return; }
    try {
      const response = await options.fetch(options.url, { method: "POST", headers: options.sign(body), body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(notifyTimeoutMs)]) });
      await response.body?.cancel();
      if (response.status !== 200) log({ event: "token-agent-notify-failed", agentId, roomId, status: response.status });
    } catch (error) {
      log({ event: "token-agent-notify-failed", agentId, roomId, error: error instanceof Error ? error.name : "unknown" });
    }
  };
}
