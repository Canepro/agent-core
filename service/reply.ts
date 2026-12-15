import type { Reply } from "./contract/callbacks.ts";
export type { Reply } from "./contract/callbacks.ts";
import { randomUUID } from "node:crypto";
import { classifyError } from "./failures.ts";
import { signedHeaders } from "./signing.ts";
import type { Fetch } from "./tools/http.ts";

// The service's one way out to Rocket.Chat: the app's signed /reply, which
// edits a placeholder the app recorded (ADR 0028). An answer and a
// reproduction run both reply through here.

export type Delivery = "delivered" | "refused" | "failed";

export interface ReplyDeps {
  appUrl: string;
  secret: string;
  fetch: Fetch;
  log: (line: Record<string, unknown>) => void;
  /** The waits before each retry of a final reply; one retry per entry. */
  retryDelaysMs?: number[] | undefined;
}

export const replyTimeoutMs = 20_000;
export const defaultRetryDelaysMs = [1000, 4000, 15_000];

/** Sends one update. Ordinary reply refusals are final; plan closures stay retryable unless their request can never succeed. */
export async function sendReply(deps: ReplyDeps, replyId: string, reply: Reply): Promise<Delivery> {
  // The nonce makes every signed body unique, so the app's replay check never refuses a real update.
  const body = JSON.stringify({ replyId, nonce: randomUUID(), ...reply });
  try {
    const response = await deps.fetch(`${deps.appUrl}/reply`, { method: "POST", headers: signedHeaders(deps.secret, body), body, redirect: "error", signal: AbortSignal.timeout(replyTimeoutMs) });
    await response.body?.cancel();
    if (response.ok) return "delivered";
    deps.log({ event: "reply-refused", replyId, status: response.status });
    // ReplyEndpoint's planState path: 400 is an invalid request and 404 is
    // an unknown plan. Authentication (401) and room access (403) can recover.
    if (reply.planState !== undefined) return response.status === 400 || response.status === 404 ? "refused" : "failed";
    return response.status >= 500 || response.status === 429 ? "failed" : "refused";
  } catch (error) {
    deps.log({ event: "reply-failed", replyId, ...classifyError(error).log });
    return "failed";
  }
}

/** Sends a final reply, retrying a failed attempt after each of retryDelaysMs. */
export async function deliverReply(deps: ReplyDeps, replyId: string, reply: Reply): Promise<Delivery> {
  let outcome = await sendReply(deps, replyId, reply);
  for (const delay of deps.retryDelaysMs ?? defaultRetryDelaysMs) {
    if (outcome !== "failed") break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    outcome = await sendReply(deps, replyId, reply);
  }
  return outcome;
}
