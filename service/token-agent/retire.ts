import type { Fetch } from "../tools/http.ts";
import type { Presence } from "./presence.ts";

// The end of a retired token agent (host.ts, from the Agents page's removal
// in page-source.ts), settled only on proof: its presence closed and every
// answer and REST write it counted finished, and its token confirmed dead on
// the workspace. A bounded drain that ended with work still in flight, a
// logout Rocket.Chat did not confirm, a 5xx or a network failure all leave
// the retirement pending, the presence closed, for the next read to try
// again. The ordinary stop (lifecycle.ts) still only promises its bounded
// wait; this file adds the check, it never changes that promise. Each
// settlement runs apart from the host's reloads (retirements below): a slow
// logout never holds a sibling's create, edit or disable.

/** How long one logout or one check of the token may take. */
export const TOKEN_CHECK_TIMEOUT_MS = 10_000;

/** How a token ended: logged out now, or already refused by the workspace on an independent check. */
export type TokenEnd = "revoked" | "already-invalid";

export type Retirement =
  | { agentId: string; outcome: "released"; token: TokenEnd }
  | { agentId: string; outcome: "pending"; reason: "drain-incomplete" | "revoke-unconfirmed" | "agent-unknown" | "approvals-withdraw-failed" | "token-shared" };

/**
 * Ends one token's session: POST /api/v1/logout through the agent's own credential (rocketchat-token.ts, which stays
 * on the workspace's origin), released only on Rocket.Chat's `{ status: "success" }`. Any other answer is checked
 * with GET /api/v1/me: only a 401 there proves the token is already dead. Logs the status or error class, never a body.
 * A logout answered 401, as an already dead token's is, logs nothing unless GET /api/v1/me then says otherwise.
 */
export async function endToken(fetch: Fetch, rcUrl: string, agentId: string, log: (line: Record<string, unknown>) => void, signal?: AbortSignal): Promise<TokenEnd | undefined> {
  const call = (path: string, method: string) => fetch(`${rcUrl}${path}`, { method, signal: AbortSignal.any([AbortSignal.timeout(TOKEN_CHECK_TIMEOUT_MS), ...(signal === undefined ? [] : [signal])]) });
  let held: { status: number } | undefined;
  const failed = (detail: { status: number } | { error: string }): void => {
    if (held !== undefined) log({ event: "token-agent-revoke-failed", agentId, ...held });
    held = undefined;
    log({ event: "token-agent-revoke-failed", agentId, ...detail });
  };
  const errorClass = (error: unknown): string => (error instanceof Error ? error.name : "unknown");
  try {
    const response = await call("/api/v1/logout", "POST");
    const body = await response.json().catch(() => undefined) as { status?: unknown } | undefined;
    if (response.status === 200 && body?.status === "success") return "revoked";
    if (response.status === 401) held = { status: 401 };
    else failed({ status: response.status });
  } catch (error) {
    failed({ error: errorClass(error) });
  }
  try {
    const me = await call("/api/v1/me", "GET");
    await me.body?.cancel().catch(() => undefined);
    if (me.status === 401) return "already-invalid";
    failed({ status: me.status });
  } catch (error) {
    failed({ error: errorClass(error) });
  }
  return undefined;
}

/**
 * Settles one retired agent: closes its presence if still open, waits for its drain, and ends its token only once
 * nothing it counted is in flight. Safe to call again: a drain already confirmed and a token already ended stay so.
 */
export async function settleRetirement(agentId: string, one: Retiring | undefined, signal?: AbortSignal): Promise<Retirement> {
  if (one === undefined) return { agentId, outcome: "pending", reason: "agent-unknown" };
  one.presence.stop("removed");
  await one.presence.finished;
  const { running, working } = one.presence.state;
  if (running > 0 || working > 0) return { agentId, outcome: "pending", reason: "drain-incomplete" };
  // File standing approvals end before the token does. A failed withdrawal leaves the retirement pending so the
  // next read tries again, and the page is not told the seat is released while those approvals still stand.
  if (one.withdrawApprovals !== undefined && !await one.withdrawApprovals()) return { agentId, outcome: "pending", reason: "approvals-withdraw-failed" };
  // Another live or held entry holds the same credential (consumers/rocketchat-token.ts tokenEquality): a logout would end it too, so none yet.
  if (one.shared?.() === true) return { agentId, outcome: "pending", reason: "token-shared" };
  const token = await one.revoke(signal);
  if (token === "revoked" && one.provenDead !== undefined && !await one.provenDead(signal)) return { agentId, outcome: "pending", reason: "revoke-unconfirmed" };
  return token === undefined ? { agentId, outcome: "pending", reason: "revoke-unconfirmed" } : { agentId, outcome: "released", token };
}

/** Hears how one retirement settled. */
export type Settled = ((outcome: Retirement) => void) | undefined;

/** A retired agent as the host holds it: its presence, the end of its token, and its file-approval withdrawal (host.ts). */
export interface Retiring {
  presence: Presence;
  revoke(signal?: AbortSignal): Promise<TokenEnd | undefined>;
  /** False when the withdrawal did not land. The retirement stays pending and is tried again. */
  withdrawApprovals?: () => Promise<boolean>;
  /** True while another entry holds the same token bytes: the retirement waits as `token-shared`, with no logout. */
  shared?: () => boolean;
  /**
   * For a token whose logout is not known to end it (an admin agent's personal access token): released only once
   * GET /api/v1/me answers 401 after the logout.
   */
  provenDead?: (signal?: AbortSignal) => Promise<boolean>;
}

/**
 * The host's settlements, each in the background and at most one per agent at a time: asked again while one runs,
 * that one stands and nothing new starts. Each logs its own `token-agent-retire` line and then calls its `done`.
 * `stop` aborts the token calls in flight, which leaves those retirements pending; `idle` resolves once none runs.
 */
export function retirements(log: (line: Record<string, unknown>) => void) {
  const running = new Map<string, Promise<void>>();
  const ending = new AbortController();
  return {
    /** Starts one agent's settlement unless one is already running. */
    settle(agentId: string, one: Retiring | undefined, done: (outcome: Retirement) => void): void {
      if (running.has(agentId)) return;
      running.set(agentId, settleRetirement(agentId, one, ending.signal)
        .catch((): Retirement => ({ agentId, outcome: "pending", reason: "revoke-unconfirmed" }))
        .then((outcome) => {
          running.delete(agentId);
          log({ event: "token-agent-retire", ...outcome });
          done(outcome);
        })
        .catch(() => undefined));
    },
    stop(): void { ending.abort(); },
    async idle(): Promise<void> { await Promise.all(running.values()); },
  };
}
